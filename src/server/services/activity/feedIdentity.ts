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
  db: IdentityDb,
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
  // The JSON filter is case-sensitive and a workspace-set username is typed by
  // hand, so match the login as stored and lower-cased.
  const spellings = login ? [...new Set([login, login.toLowerCase()])] : [];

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
