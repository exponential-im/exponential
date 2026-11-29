/**
 * What a workspace shipped in one ISO week, for the top of the activity page.
 *
 * "Shipped" is read from the activity log, not from the entities' current
 * state, so a past week keeps showing what finished in it: a merged pull
 * request, a ticket moved to Done, a completed action, project or goal, a
 * feature that went live. Everything is attributed to the person behind it
 * (an agent's owner, a GitHub login's holder — see feedIdentity.ts).
 *
 * Page events are never read: this is shown to every member and a page may be
 * private.
 */
import type { PrismaClient } from "@prisma/client";
import {
  endOfISOWeek,
  setISOWeek,
  setISOWeekYear,
  startOfISOWeek,
} from "date-fns";
import { buildActionAccessWhere } from "~/server/services/access/resolvers/actionResolver";
import { getActivityPeople, type ActivityPerson } from "./activityPeople";
import { createPersonResolver, type PersonRef } from "./feedIdentity";

export type ShippedKind =
  | "pr"
  | "ticket"
  | "action"
  | "project"
  | "goal"
  | "feature";

export interface ShippedItem {
  /** The activity event's id. */
  id: string;
  kind: ShippedKind;
  title: string;
  at: Date;
  person: PersonRef | null;
  /** External link (a pull request on GitHub). */
  url: string | null;
  /** In-app path relative to the workspace, as in `ActivityFeedEvent.entityPath`. */
  path: string | null;
  /** Where it happened: the repository for a pull request. */
  context: string | null;
}

export interface ShippedPerson extends ActivityPerson {
  prsMerged: number;
  ticketsDone: number;
  actionsDone: number;
}

export interface WeekShipped {
  weekStart: Date;
  weekEnd: Date;
  totals: {
    prsMerged: number;
    ticketsDone: number;
    actionsDone: number;
    /** Projects and goals completed, features gone live. */
    milestones: number;
  };
  /** Newest first, capped at {@link MAX_ITEMS}. */
  items: ShippedItem[];
  /** Every teammate, busiest first, with what they shipped. */
  people: ShippedPerson[];
}

/** Ticket statuses that mean the work has landed. */
const TICKET_DONE = new Set(["DONE", "DEPLOYED"]);
const ACTION_DONE = "COMPLETED";
const FEATURE_LIVE = "SHIPPED";
const MAX_ITEMS = 60;
/** Most outcome rows read for one week. */
const MAX_ROWS = 3000;

function metaString(metadata: unknown, key: string): string | null {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const value = (metadata as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** Monday 00:00 → Sunday 23:59:59.999 of the given ISO week, or of `now`'s. */
export function isoWeekRange(
  now: Date,
  week?: { isoYear: number; isoWeek: number },
): { from: Date; to: Date } {
  const anchor = week
    ? setISOWeek(setISOWeekYear(now, week.isoYear), week.isoWeek)
    : now;
  return { from: startOfISOWeek(anchor), to: endOfISOWeek(anchor) };
}

export async function getWeekShipped(
  db: PrismaClient,
  args: {
    workspaceId: string;
    isoYear?: number;
    isoWeek?: number;
    now?: Date;
    /**
     * Who is reading. A live action completion carries no name, and an
     * action is not readable by every member, so its name is looked up only
     * for a known viewer and only if they can open it. Without one (the
     * shared week summary) such completions are counted but not named.
     */
    viewerId?: string;
  },
): Promise<WeekShipped> {
  const now = args.now ?? new Date();
  const range = isoWeekRange(
    now,
    args.isoYear !== undefined && args.isoWeek !== undefined
      ? { isoYear: args.isoYear, isoWeek: args.isoWeek }
      : undefined,
  );

  const [rows, people] = await Promise.all([
    db.workspaceActivityEvent.findMany({
      where: {
        workspaceId: args.workspaceId,
        createdAt: { gte: range.from, lte: range.to },
        OR: [
          { entityType: "github_pull_request", action: "completed" },
          { entityType: "ticket", action: { in: ["status_changed", "completed"] } },
          // Live completions are a status change to COMPLETED; the backfill
          // wrote them as `completed`.
          { entityType: "action", action: { in: ["status_changed", "completed"] } },
          { entityType: "project", action: "completed" },
          { entityType: "goal", action: "completed" },
          { entityType: "feature", action: "status_changed" },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: MAX_ROWS,
      select: {
        id: true,
        createdAt: true,
        entityType: true,
        entityId: true,
        action: true,
        metadata: true,
        user: { select: { id: true, name: true, image: true, isAgent: true } },
      },
    }),
    getActivityPeople(db, { workspaceId: args.workspaceId, now, range }),
  ]);

  // Keep only the rows that are an outcome, newest per entity: a ticket that
  // went Done and then Deployed in the same week shipped once.
  const seen = new Set<string>();
  const outcomes = rows.filter((row) => {
    if (row.entityType === "ticket" && row.action === "status_changed") {
      const to = metaString(row.metadata, "to");
      if (!to || !TICKET_DONE.has(to)) return false;
    }
    if (row.entityType === "action" && row.action === "status_changed") {
      if (metaString(row.metadata, "to") !== ACTION_DONE) return false;
    }
    if (row.entityType === "feature") {
      if (metaString(row.metadata, "to") !== FEATURE_LIVE) return false;
    }
    const key = `${row.entityType}:${row.entityId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const ticketIds = outcomes
    .filter((row) => row.entityType === "ticket")
    .map((row) => row.entityId);
  // A live completion carries only the two statuses, so its name is read
  // from the action: this workspace's, and only those the viewer can open.
  const viewerId = args.viewerId;
  const unnamedActionIds = outcomes
    .filter(
      (row) =>
        row.entityType === "action" &&
        !metaString(row.metadata, "name") &&
        !metaString(row.metadata, "title"),
    )
    .map((row) => row.entityId);
  const [tickets, actions, personOf] = await Promise.all([
    ticketIds.length > 0
      ? db.ticket.findMany({
          where: {
            id: { in: ticketIds },
            product: { workspaceId: args.workspaceId },
          },
          select: {
            id: true,
            title: true,
            number: true,
            product: { select: { slug: true } },
          },
        })
      : Promise.resolve([]),
    viewerId && unnamedActionIds.length > 0
      ? db.action.findMany({
          where: {
            AND: [
              { id: { in: unnamedActionIds }, workspaceId: args.workspaceId },
              buildActionAccessWhere(viewerId),
            ],
          },
          select: { id: true, name: true },
        })
      : Promise.resolve([]),
    createPersonResolver(db, outcomes, args.workspaceId),
  ]);
  const ticketById = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  const actionNameById = new Map(actions.map((action) => [action.id, action.name]));

  const shipped = new Map<string, ShippedPerson>(
    people.people.map((person) => [
      person.id,
      { ...person, prsMerged: 0, ticketsDone: 0, actionsDone: 0 },
    ]),
  );
  const totals = { prsMerged: 0, ticketsDone: 0, actionsDone: 0, milestones: 0 };
  const items: ShippedItem[] = [];

  for (const row of outcomes) {
    const { person } = personOf(row);
    const credit = person ? shipped.get(person.id) : undefined;
    const label =
      metaString(row.metadata, "name") ?? metaString(row.metadata, "title");
    let item: Omit<ShippedItem, "id" | "at" | "person"> | null = null;

    switch (row.entityType) {
      case "github_pull_request":
        totals.prsMerged += 1;
        if (credit) credit.prsMerged += 1;
        item = {
          kind: "pr",
          title: label ?? row.entityId,
          url: metaString(row.metadata, "prUrl"),
          path: null,
          context: metaString(row.metadata, "repoFullName"),
        };
        break;
      case "ticket": {
        const ticket = ticketById.get(row.entityId);
        // A ticket that no longer exists has no title worth showing.
        if (!ticket && !label) break;
        totals.ticketsDone += 1;
        if (credit) credit.ticketsDone += 1;
        item = {
          kind: "ticket",
          title: ticket?.title ?? label ?? "",
          url: null,
          path: ticket
            ? `/products/${ticket.product.slug}/tickets/${ticket.number}`
            : null,
          context: null,
        };
        break;
      }
      case "action": {
        totals.actionsDone += 1;
        if (credit) credit.actionsDone += 1;
        const name = label ?? actionNameById.get(row.entityId);
        if (name) {
          item = {
            kind: "action",
            title: name,
            url: null,
            path: `/actions/${row.entityId}`,
            context: null,
          };
        }
        break;
      }
      default:
        totals.milestones += 1;
        if (label) {
          item = {
            kind: row.entityType as "project" | "goal" | "feature",
            title: label,
            url: null,
            path: null,
            context: null,
          };
        }
    }

    if (item && items.length < MAX_ITEMS) {
      items.push({ id: row.id, at: row.createdAt, person, ...item });
    }
  }

  return {
    weekStart: range.from,
    weekEnd: range.to,
    totals,
    items,
    people: [...shipped.values()],
  };
}
