/**
 * Unit tests for the activity page's "Shipped this week" reader. Mocked
 * Prisma — no real DB.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import { getWeekShipped, isoWeekRange } from "../weekShipped";

const WORKSPACE_ID = "ws-1";
// A Wednesday; its ISO week runs Mon 15 → Sun 21 June 2026.
const NOW = new Date("2026-06-17T12:00:00.000Z");

const JAMES = { id: "user-james", name: "James Farrell", image: null, isAgent: false };
const DESKTOP = { id: "shadow-1", name: "James (desktop)", image: null, isAgent: true };

let seq = 0;
function event(overrides: Record<string, unknown>) {
  seq += 1;
  return {
    id: `evt-${seq}`,
    createdAt: new Date("2026-06-16T10:00:00.000Z"),
    entityType: "ticket",
    entityId: `entity-${seq}`,
    action: "status_changed",
    metadata: null,
    user: JAMES,
    ...overrides,
  };
}

describe("getWeekShipped", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.workspaceUser.findMany.mockResolvedValue(
      [JAMES, DESKTOP].map((user) => ({ user })) as never,
    );
    db.workspaceActivityEvent.groupBy.mockResolvedValue([
      { userId: JAMES.id, _count: { _all: 3 } },
    ] as never);
    db.externalAgent.findMany.mockResolvedValue([
      {
        name: "James (desktop)",
        shadowUserId: DESKTOP.id,
        owner: { id: JAMES.id, name: JAMES.name, image: JAMES.image },
      },
    ] as never);
    db.integration.findMany.mockResolvedValue([] as never);
    db.integrationUserMapping.findMany.mockResolvedValue([] as never);
    db.user.findMany.mockResolvedValue([] as never);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
  });

  /** First call reads the week's outcome rows; later ones count GitHub logins. */
  function outcomeRows(rows: unknown[]) {
    db.workspaceActivityEvent.findMany.mockImplementation(((args: {
      where?: { OR?: unknown };
    }) => Promise.resolve(args.where?.OR ? rows : [])) as never);
  }

  it("counts merged PRs, done tickets and completed actions, under the person behind them", async () => {
    outcomeRows([
      event({
        entityType: "github_pull_request",
        entityId: "acme/app#12",
        action: "completed",
        metadata: { title: "fix: geocoding", prUrl: "https://github.com/acme/app/pull/12", repoFullName: "acme/app" },
        user: DESKTOP,
      }),
      event({ entityId: "ticket-1", metadata: { from: "QA", to: "DONE" } }),
      event({ entityId: "ticket-2", metadata: { from: "BACKLOG", to: "IN_PROGRESS" } }),
      event({ entityType: "action", entityId: "action-1", action: "completed", metadata: { name: "Call the venue" } }),
    ]);
    db.ticket.findMany.mockResolvedValue([
      { id: "ticket-1", title: "Seeded towns confirm their district", number: 41, product: { slug: "clear" } },
    ] as never);

    const result = await getWeekShipped(db, { workspaceId: WORKSPACE_ID, now: NOW });

    expect(result.totals).toEqual({ prsMerged: 1, ticketsDone: 1, actionsDone: 1, milestones: 0 });
    expect(result.items.map((i) => [i.kind, i.title, i.person?.name, i.path ?? i.url])).toEqual([
      ["pr", "fix: geocoding", "James Farrell", "https://github.com/acme/app/pull/12"],
      ["ticket", "Seeded towns confirm their district", "James Farrell", "/products/clear/tickets/41"],
      ["action", "Call the venue", "James Farrell", "/actions/action-1"],
    ]);
    // The agent's merge is its owner's.
    expect(result.people[0]).toMatchObject({
      id: JAMES.id,
      prsMerged: 1,
      ticketsDone: 1,
      actionsDone: 1,
    });
  });

  it("counts a ticket that went Done and then Deployed once", async () => {
    outcomeRows([
      event({ entityId: "ticket-1", metadata: { from: "DONE", to: "DEPLOYED" } }),
      event({ entityId: "ticket-1", metadata: { from: "QA", to: "DONE" } }),
    ]);
    db.ticket.findMany.mockResolvedValue([
      { id: "ticket-1", title: "One ticket", number: 7, product: { slug: "clear" } },
    ] as never);

    const result = await getWeekShipped(db, { workspaceId: WORKSPACE_ID, now: NOW });

    expect(result.totals.ticketsDone).toBe(1);
    expect(result.items).toHaveLength(1);
  });

  it("counts a live action completion, a status change to COMPLETED, and names it from the action", async () => {
    outcomeRows([
      event({ entityType: "action", entityId: "action-1", metadata: { from: "ACTIVE", to: "COMPLETED" } }),
      event({ entityType: "action", entityId: "action-2", metadata: { from: "COMPLETED", to: "ACTIVE" } }),
    ]);
    db.action.findMany.mockResolvedValue([{ id: "action-1", name: "Book the venue" }] as never);

    const result = await getWeekShipped(db, {
      workspaceId: WORKSPACE_ID,
      now: NOW,
      viewerId: "viewer-1",
    });

    expect(result.totals.actionsDone).toBe(1);
    expect(result.items.map((i) => [i.kind, i.title, i.path])).toEqual([
      ["action", "Book the venue", "/actions/action-1"],
    ]);
    expect(result.people[0]).toMatchObject({ id: JAMES.id, actionsDone: 1 });
    // Scoped to the workspace and to what the viewer may open.
    const where = db.action.findMany.mock.calls[0]![0]!.where as { AND: unknown[] };
    expect(where.AND[0]).toEqual({ id: { in: ["action-1"] }, workspaceId: WORKSPACE_ID });
    expect(JSON.stringify(where.AND[1])).toContain('"createdById":"viewer-1"');
  });

  it("counts but does not name an unnamed completion when there is no viewer", async () => {
    outcomeRows([
      event({ entityType: "action", entityId: "action-1", metadata: { from: "ACTIVE", to: "COMPLETED" } }),
    ]);

    const result = await getWeekShipped(db, { workspaceId: WORKSPACE_ID, now: NOW });

    expect(result.totals.actionsDone).toBe(1);
    expect(result.items).toEqual([]);
    expect(db.action.findMany).not.toHaveBeenCalled();
  });

  it("reads tickets from this workspace only", async () => {
    outcomeRows([event({ entityId: "ticket-1", metadata: { to: "DONE" } })]);

    await getWeekShipped(db, { workspaceId: WORKSPACE_ID, now: NOW });

    expect(db.ticket.findMany.mock.calls[0]![0]!.where).toEqual({
      id: { in: ["ticket-1"] },
      product: { workspaceId: WORKSPACE_ID },
    });
  });

  it("reads the asked-for ISO week, Monday to Sunday", () => {
    const range = isoWeekRange(NOW, { isoYear: 2026, isoWeek: 24 });
    expect(range.from.getDay()).toBe(1);
    expect(range.to.getDay()).toBe(0);
    expect(range.to.getTime() - range.from.getTime()).toBeLessThan(7 * 24 * 60 * 60 * 1000);
    expect(isoWeekRange(NOW).from.getTime()).toBeGreaterThan(range.from.getTime());
  });
});
