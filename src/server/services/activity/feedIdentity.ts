/**
 * Who is behind an activity event.
 *
 * One person shows up in the feed under several identities: their own `User`,
 * the shadow `User` of each External agent they own (ADR-0049), and a GitHub
 * login on rows the webhook could not pair with a user when it wrote them.
 * This module folds those back onto the person, read-side, so the feed can say
 * "James" and filter by James. Nothing here writes: the event rows keep the
 * identity they were recorded with, and a surface can still show them split.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { resolveGithubIdentities } from "~/server/services/github/memberLogins";
import { GITHUB_ENTITY_PREFIX } from "./deriveActivitySource";

/** A human, as the feed shows them. */
export interface PersonRef {
  id: string;
  name: string | null;
  image: string | null;
}

/** How a person acted when the event was not recorded under their own user. */
export type ActorVia =
  | { kind: "agent"; name: string }
  | { kind: "github"; login: string };

type IdentityDb = Pick<
  PrismaClient,
  "externalAgent" | "workspaceUser" | "integration" | "integrationUserMapping" | "user"
>;

/**
 * Every spelling of `login` that unattributed GitHub rows in the workspace
 * carry as `metadata.author`. GitHub logins are case-insensitive but the
 * webhook stores the author as it arrived, and Prisma's JSON equality is
 * case-sensitive, so the person filter asks the database which spellings
 * exist and matches those exactly.
 */
async function githubAuthorSpellings(
  db: Pick<PrismaClient, "$queryRaw">,
  workspaceId: string,
  login: string,
): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ author: string }>>`
    SELECT DISTINCT "metadata"->>'author' AS author
    FROM "WorkspaceActivityEvent"
    WHERE "workspaceId" = ${workspaceId}
      AND "userId" IS NULL
      AND "entityType" LIKE ${`${GITHUB_ENTITY_PREFIX}%`}
      AND lower("metadata"->>'author') = ${login.toLowerCase()}
  `;
  return rows.map((row) => row.author);
}

/** Each agent shadow user's agent name and owner, keyed by shadow user id. */
export async function resolveAgentOwners(
  db: Pick<PrismaClient, "externalAgent">,
  shadowUserIds: string[],
): Promise<Map<string, { agentName: string; owner: PersonRef }>> {
  const owners = new Map<string, { agentName: string; owner: PersonRef }>();
  if (shadowUserIds.length === 0) return owners;
  const agents = await db.externalAgent.findMany({
    where: { shadowUserId: { in: shadowUserIds } },
    select: {
      name: true,
      shadowUserId: true,
      owner: { select: { id: true, name: true, image: true } },
    },
  });
  for (const agent of agents) {
    owners.set(agent.shadowUserId, { agentName: agent.name, owner: agent.owner });
  }
  return owners;
}

/**
 * The workspace member behind each GitHub login, keyed by lower-cased login.
 * Uses the same three trusted links as the rest of the app
 * (`resolveGithubIdentities`); a login nobody in the workspace holds is absent.
 */
export async function resolveGithubPeople(
  db: IdentityDb,
  workspaceId: string,
): Promise<Map<string, PersonRef>> {
  const members = await db.workspaceUser.findMany({
    where: { workspaceId, user: { isAgent: false } },
    select: { user: { select: { id: true, name: true, image: true } } },
  });
  const byId = new Map(members.map(({ user }) => [user.id, user]));
  const identities = await resolveGithubIdentities(db, workspaceId, [...byId.keys()]);

  const people = new Map<string, PersonRef>();
  for (const [userId, { login }] of identities) {
    const person = byId.get(userId);
    if (person) people.set(login.toLowerCase(), person);
  }
  return people;
}

/** The slice of an event row needed to say who is behind it. */
export interface IdentityRow {
  entityType: string;
  metadata: unknown;
  user: { id: string; name: string | null; image: string | null; isAgent: boolean } | null;
}

export interface ResolvedPerson {
  person: PersonRef | null;
  via: ActorVia | null;
}

function readAuthor(metadata: unknown): string | null {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const author = (metadata as Record<string, unknown>).author;
    if (typeof author === "string" && author.length > 0) return author;
  }
  return null;
}

/**
 * Build a lookup that says who is behind each of `rows`: the actor, the owner
 * of the agent that acted, or the member holding the GitHub login on a row
 * with no user. Both queries are skipped when no row needs them. Without a
 * `workspaceId` (the cross-workspace feed) GitHub logins are left unresolved.
 */
export async function createPersonResolver(
  db: IdentityDb,
  rows: IdentityRow[],
  workspaceId?: string,
): Promise<(row: IdentityRow) => ResolvedPerson> {
  const agentOwners = await resolveAgentOwners(db, [
    ...new Set(rows.flatMap((row) => (row.user?.isAgent ? [row.user.id] : []))),
  ]);
  const needsGithubPeople =
    workspaceId !== undefined &&
    rows.some(
      (row) =>
        row.user === null && row.entityType.startsWith(GITHUB_ENTITY_PREFIX),
    );
  const githubPeople = needsGithubPeople
    ? await resolveGithubPeople(db, workspaceId)
    : new Map<string, PersonRef>();

  return (row) => {
    if (row.user) {
      const owned = row.user.isAgent ? agentOwners.get(row.user.id) : undefined;
      if (owned) {
        return { person: owned.owner, via: { kind: "agent", name: owned.agentName } };
      }
      if (row.user.isAgent) return { person: null, via: null };
      return {
        person: { id: row.user.id, name: row.user.name, image: row.user.image },
        via: null,
      };
    }
    if (row.entityType.startsWith(GITHUB_ENTITY_PREFIX)) {
      const login = readAuthor(row.metadata);
      const holder = login ? githubPeople.get(login.toLowerCase()) : undefined;
      if (login && holder) return { person: holder, via: { kind: "github", login } };
    }
    return { person: null, via: null };
  };
}

/** Rows a webhook recorded with a GitHub login but no user. */
export function unattributedGithubWhere(): Prisma.WorkspaceActivityEventWhereInput {
  return { userId: null, entityType: { startsWith: GITHUB_ENTITY_PREFIX } };
}

/**
 * The `where` fragment for "events by this person". With `splitAgents` off
 * (the default) it covers the person's own user, every agent they own, and
 * unattributed GitHub rows under their login. With it on, only the id itself
 * plus their GitHub rows: an agent's id then selects that agent alone.
 *
 * Wrap the result in `AND` — it carries its own `OR`.
 */
export async function buildActorWhere(
  db: IdentityDb & Pick<PrismaClient, "$queryRaw">,
  args: { workspaceId: string; actorId: string; splitAgents?: boolean },
): Promise<Prisma.WorkspaceActivityEventWhereInput> {
  const [agents, identities] = await Promise.all([
    args.splitAgents
      ? Promise.resolve([])
      : db.externalAgent.findMany({
          where: { ownerId: args.actorId },
          select: { shadowUserId: true },
        }),
    resolveGithubIdentities(db, args.workspaceId, [args.actorId]),
  ]);
  const userIds = [args.actorId, ...agents.map((agent) => agent.shadowUserId)];
  const login = identities.get(args.actorId)?.login;
  const spellings = login
    ? await githubAuthorSpellings(db, args.workspaceId, login)
    : [];

  return {
    OR: [
      { userId: { in: userIds } },
      ...(spellings.length > 0
        ? [
            {
              ...unattributedGithubWhere(),
              OR: spellings.map((spelling) => ({
                metadata: { path: ["author"], equals: spelling },
              })),
            },
          ]
        : []),
    ],
  };
}
