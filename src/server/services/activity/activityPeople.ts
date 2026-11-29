/**
 * The people strip on the workspace activity page: every teammate, with how
 * much they did recently, and the agents that acted for them.
 *
 * A person's count is rolled up the same way the feed's person filter is
 * (`buildActorWhere`): their own events, their agents' events, and GitHub rows
 * recorded under their login. Each agent keeps its own count too, so the page
 * can show them split. Page edits are not counted (see the query below).
 */
import type { PrismaClient } from "@prisma/client";
import { HIDDEN_ENTITY_TYPES } from "./feed";
import { PAGE_ENTITY_TYPE } from "./pageActivity";
import {
  resolveAgentOwners,
  resolveGithubPeople,
  unattributedGithubWhere,
} from "./feedIdentity";

/** How far back the strip counts. */
export const ACTIVITY_PEOPLE_WINDOW_DAYS = 7;

/** Most unattributed GitHub rows read to count logins. */
const MAX_GITHUB_ROWS = 5000;

export interface ActivityPersonAgent {
  /** The agent's shadow user id — what the feed's person filter takes. */
  id: string;
  name: string;
  count: number;
}

export interface ActivityPerson {
  id: string;
  name: string | null;
  image: string | null;
  /** Events recorded under their own user or their GitHub login. */
  ownCount: number;
  /** `ownCount` plus everything their agents did. */
  totalCount: number;
  agents: ActivityPersonAgent[];
}

export interface ActivityPeople {
  /** Busiest first; teammates with nothing in the window come last. */
  people: ActivityPerson[];
  windowDays: number;
}

function readAuthor(metadata: unknown): string | null {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const author = (metadata as Record<string, unknown>).author;
    if (typeof author === "string" && author.length > 0) return author;
  }
  return null;
}

export async function getActivityPeople(
  db: PrismaClient,
  args: {
    workspaceId: string;
    now?: Date;
    /** Count this range instead of the last seven days (both ends included). */
    range?: { from: Date; to: Date };
  },
): Promise<ActivityPeople> {
  const now = args.now ?? new Date();
  const since = new Date(
    now.getTime() - ACTIVITY_PEOPLE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  );
  const window = {
    workspaceId: args.workspaceId,
    createdAt: args.range
      ? { gte: args.range.from, lte: args.range.to }
      : { gte: since },
    // Page events are left out: a page may be private, and this count is
    // shown to every member with no per-viewer access check. Counting them
    // would reveal activity on pages the viewer cannot open, and a chip could
    // promise events its filter then does not show.
    entityType: { notIn: [...HIDDEN_ENTITY_TYPES, PAGE_ENTITY_TYPE] },
  };

  const [members, counted, githubRows, githubPeople] = await Promise.all([
    db.workspaceUser.findMany({
      where: { workspaceId: args.workspaceId },
      select: {
        user: { select: { id: true, name: true, image: true, isAgent: true } },
      },
    }),
    db.workspaceActivityEvent.groupBy({
      by: ["userId"],
      where: { ...window, userId: { not: null } },
      _count: { _all: true },
    }),
    db.workspaceActivityEvent.findMany({
      where: { ...window, ...unattributedGithubWhere() },
      select: { metadata: true },
      orderBy: { createdAt: "desc" },
      take: MAX_GITHUB_ROWS,
    }),
    resolveGithubPeople(db, args.workspaceId),
  ]);

  const countByUser = new Map<string, number>();
  for (const row of counted) {
    if (row.userId) countByUser.set(row.userId, row._count._all);
  }

  // Someone who acted here but is no longer a member still gets a face.
  const users = new Map(members.map(({ user }) => [user.id, user]));
  const strangers = [...countByUser.keys()].filter((id) => !users.has(id));
  if (strangers.length > 0) {
    const extra = await db.user.findMany({
      where: { id: { in: strangers } },
      select: { id: true, name: true, image: true, isAgent: true },
    });
    for (const user of extra) users.set(user.id, user);
  }

  const agentIds = [...users.values()].filter((u) => u.isAgent).map((u) => u.id);
  const agentOwners = await resolveAgentOwners(db, agentIds);

  const people = new Map<string, ActivityPerson>();
  const personFor = (ref: { id: string; name: string | null; image: string | null }) => {
    let person = people.get(ref.id);
    if (!person) {
      person = {
        id: ref.id,
        name: ref.name,
        image: ref.image,
        ownCount: 0,
        totalCount: 0,
        agents: [],
      };
      people.set(ref.id, person);
    }
    return person;
  };

  for (const user of users.values()) {
    const count = countByUser.get(user.id) ?? 0;
    const owned = user.isAgent ? agentOwners.get(user.id) : undefined;
    if (owned) {
      const owner = personFor(owned.owner);
      owner.agents.push({ id: user.id, name: owned.agentName, count });
      owner.totalCount += count;
    } else {
      // A human — or an agent user with no agent row, shown as itself.
      const person = personFor(user);
      person.ownCount += count;
      person.totalCount += count;
    }
  }

  for (const row of githubRows) {
    const login = readAuthor(row.metadata);
    const holder = login ? githubPeople.get(login.toLowerCase()) : undefined;
    if (!holder) continue;
    const person = personFor(holder);
    person.ownCount += 1;
    person.totalCount += 1;
  }

  for (const person of people.values()) {
    person.agents.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  return {
    people: [...people.values()].sort(
      (a, b) =>
        b.totalCount - a.totalCount ||
        (a.name ?? "").localeCompare(b.name ?? ""),
    ),
    windowDays: ACTIVITY_PEOPLE_WINDOW_DAYS,
  };
}
