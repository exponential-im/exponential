/**
 * Unit tests for the `search` router's `global` procedure.
 *
 * Uses `vitest-mock-extended`'s `mockDeep<PrismaClient>()` instead of a real
 * database, so they run in milliseconds and CANNOT touch any real DB. Mirrors
 * the test layout from `ticket.test.ts` / `problem.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

// Seed env vars before any module imports — `vi.hoisted` runs before regular
// top-level statements. Mirrors ticket.test.ts.
vi.hoisted(() => {
  process.env.OPENAI_API_KEY ??= "sk-test-dummy";
  process.env.AUTH_SECRET ??= "test-secret-for-unit-tests";
  process.env.SKIP_ENV_VALIDATION ??= "true";
  process.env.NODE_ENV ??= "test";
  process.env.GOOGLE_CLIENT_ID ??= "test";
  process.env.GOOGLE_CLIENT_SECRET ??= "test";
  process.env.MASTRA_API_URL ??= "http://localhost:4111";
  process.env.AUTH_DISCORD_ID ??= "test";
  process.env.AUTH_DISCORD_SECRET ??= "test";
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.DATABASE_ENCRYPTION_KEY ??= "0".repeat(64);
});

// ── Stub heavy/IO modules pulled in by the wider router tree ─────────
vi.mock("openai", () => ({
  default: class MockOpenAI {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(_opts?: any) {
      // intentionally empty
    }
  },
}));

vi.mock("next-auth", () => ({
  default: () => ({
    auth: () => null,
    handlers: {},
    signIn: vi.fn(),
    signOut: vi.fn(),
  }),
}));
vi.mock("next-auth/providers/discord", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/google", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/notion", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/postmark", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/microsoft-entra-id", () => ({ default: vi.fn() }));

vi.mock("~/server/auth", () => ({
  auth: () => null,
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

// ── dbMock plumbing ─────────────────────────────────────────────────
const dbHolder: { current: DeepMockProxy<PrismaClient> | null } = {
  current: null,
};
function getDbMock(): DeepMockProxy<PrismaClient> {
  if (!dbHolder.current) {
    dbHolder.current = mockDeep<PrismaClient>();
  }
  return dbHolder.current;
}

vi.mock("~/server/db", () => {
  const proxy = new Proxy(
    {},
    {
      get(_t, prop) {
        const m = getDbMock() as unknown as Record<string | symbol, unknown>;
        return m[prop as string];
      },
    },
  );
  return { db: proxy };
});

// ── Stub side-effect-heavy modules used by sibling routers ───────────
vi.mock("~/server/services/notifications/EmailNotificationService", () => ({
  sendAssignmentNotifications: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("~/lib/blob", () => ({
  uploadToBlob: vi.fn().mockResolvedValue({ url: "blob://test" }),
}));

// KnowledgeService stub: `search.knowledge` exercises real router logic but
// never reaches OpenAI or pgvector.
const { mockKnowledgeSearch } = vi.hoisted(() => ({ mockKnowledgeSearch: vi.fn() }));
vi.mock("~/server/services/KnowledgeService", () => ({
  KnowledgeService: class MockKnowledgeService {},
  getKnowledgeService: vi.fn(() => ({ search: mockKnowledgeSearch })),
}));

// ── Imports of code under test (must come AFTER vi.mock calls) ───────
import { createMockCaller } from "~/test/trpc-helpers";
import {
  buildActionAccessWhere,
  buildDecisionAccessWhereAcrossWorkspaces,
  buildProjectAccessWhere,
  buildWorkspaceAccessWhere,
  buildWorkspaceWriteWhere,
} from "~/server/services/access";
import { matchesWhere } from "~/test/prismaWhere";

const callerId = "user-1";
const workspaceId = "ws-1";
const workspaceRef = { id: workspaceId, slug: "clear", name: "CLEAR" };

function stubEmptyResults(dbMock: DeepMockProxy<PrismaClient>) {
  dbMock.workspace.findMany.mockResolvedValue([]);
  dbMock.project.findMany.mockResolvedValue([]);
  dbMock.action.findMany.mockResolvedValue([]);
  dbMock.goal.findMany.mockResolvedValue([]);
  dbMock.keyResult.findMany.mockResolvedValue([]);
  dbMock.ticket.findMany.mockResolvedValue([]);
  dbMock.feature.findMany.mockResolvedValue([]);
  dbMock.epic.findMany.mockResolvedValue([]);
  dbMock.list.findMany.mockResolvedValue([]);
  dbMock.knowledgePage.findMany.mockResolvedValue([]);
  dbMock.transcriptionSession.findMany.mockResolvedValue([]);
  dbMock.ceremony.findMany.mockResolvedValue([]);
  dbMock.crmContact.findMany.mockResolvedValue([]);
  dbMock.crmOrganization.findMany.mockResolvedValue([]);
  dbMock.product.findMany.mockResolvedValue([]);
  dbMock.decision.findMany.mockResolvedValue([]);
  dbMock.adrDocument.findMany.mockResolvedValue([]);
  dbMock.tag.findMany.mockResolvedValue([]);
  dbMock.insight.findMany.mockResolvedValue([]);
  dbMock.research.findMany.mockResolvedValue([]);
  dbMock.retrospective.findMany.mockResolvedValue([]);
  dbMock.featureScope.findMany.mockResolvedValue([]);
  dbMock.resource.findMany.mockResolvedValue([]);
  dbMock.deal.findMany.mockResolvedValue([]);
  dbMock.collection.findMany.mockResolvedValue([]);
  dbMock.workflowDefinition.findMany.mockResolvedValue([]);
  dbMock.form.findMany.mockResolvedValue([]);
  dbMock.team.findMany.mockResolvedValue([]);
  dbMock.user.findMany.mockResolvedValue([]);
}

describe("search router — global (mocked)", () => {
  let dbMock: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    dbMock = getDbMock();
    mockReset(dbMock);
    stubEmptyResults(dbMock);
  });

  it("merges typed results across entities and strips HTML from action titles", async () => {
    dbMock.workspace.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: workspaceId, name: "CLEAR", slug: "clear" } as any,
    ]);
    dbMock.project.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "p1", name: "Onionpress Proposal", slug: "onion-p1", status: "ACTIVE", workspace: workspaceRef } as any,
    ]);
    dbMock.action.findMany.mockResolvedValue([
      {
        id: "a1",
        name: 'Watch <a href="https://example.com">Brewster talk</a>',
        kanbanStatus: "TODO",
        workspace: null,
        project: { name: "Onionpress Proposal", workspace: workspaceRef },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    ]);
    dbMock.goal.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: 7, title: "Trusted decision layer", status: "active", workspace: workspaceRef } as any,
    ]);

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "brew" });

    expect(res.query).toBe("brew");
    expect(res.results.map((r) => r.type)).toEqual([
      "workspace",
      "project",
      "action",
      "goal",
    ]);

    const action = res.results.find((r) => r.type === "action");
    expect(action?.title).toBe("Watch Brewster talk");
    expect(action?.workspace).toEqual(workspaceRef);
    expect(action?.url).toBe("/w/clear/actions/a1");

    const goal = res.results.find((r) => r.type === "goal");
    expect(goal?.id).toBe("7");
    expect(goal?.url).toBe("/w/clear/goals/7");

    const project = res.results.find((r) => r.type === "project");
    expect(project?.url).toBe("/w/clear/projects/onion-p1");
  });

  it("scopes actions via the canonical bulk resolver, excludes DELETED/DRAFT, matches name case-insensitively", async () => {
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    await caller.search.global({ query: "brew" });

    const where = dbMock.action.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.name).toEqual({ contains: "brew", mode: "insensitive" });
    expect(where?.status).toEqual({ notIn: ["DELETED", "DRAFT"] });
    // Access scoping comes from buildActionAccessWhere, not a hand-rolled copy.
    expect(where?.OR).toEqual(buildActionAccessWhere(callerId).OR);
  });

  it("finds active recurring ceremonies by name or alias, gated like ceremony.list", async () => {
    dbMock.ceremony.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "cer-1", name: "Product Prioritisation", product: { name: "Clear" }, workspace: workspaceRef } as any,
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "prior", workspaceId });

    const where = dbMock.ceremony.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.workspace).toEqual({ is: buildWorkspaceAccessWhere(callerId) });
    expect(where).toMatchObject({ workspaceId, isOneOff: false, isActive: true });
    expect(res.results).toContainEqual({
      type: "ceremony",
      id: "cer-1",
      title: "Product Prioritisation",
      subtitle: "Clear",
      workspace: workspaceRef,
      url: "/w/clear/ceremonies/cer-1",
    });
  });

  it("scopes epics to direct-or-team workspace membership, like the epic router", async () => {
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    await caller.search.global({ query: "brew" });

    const epicWhere = dbMock.epic.findMany.mock.calls[0]?.[0]?.where;
    // Access scoping comes from buildWorkspaceAccessWhere (direct OR
    // team-based membership), not a hand-rolled direct-members-only copy.
    expect(epicWhere?.workspace).toEqual({ is: buildWorkspaceAccessWhere(callerId) });
  });

  it("finds cycles: SPRINT lists only, workspace-membership gate, product-nested url", async () => {
    dbMock.list.findMany
      // Active cycles first…
      .mockResolvedValueOnce([
        {
          id: "c20",
          name: "Cycle 20",
          status: "ACTIVE",
          startDate: new Date("2026-11-13T00:00:00Z"),
          endDate: new Date("2026-11-25T00:00:00Z"),
          workspace: workspaceRef,
          product: { slug: "clear", name: "CLEAR" },
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any)
      // …then the rest.
      .mockResolvedValueOnce([
        {
          id: "c22",
          name: "Cycle 22",
          status: "PLANNED",
          startDate: new Date("2026-12-11T00:00:00Z"),
          endDate: new Date("2026-12-23T00:00:00Z"),
          workspace: workspaceRef,
          product: { slug: "clear", name: "CLEAR" },
        },
        {
          id: "legacy",
          name: "Cycle 3",
          status: "COMPLETED",
          startDate: null,
          endDate: null,
          workspace: workspaceRef,
          product: null,
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any);

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "cycle", limit: 5 });

    const [activeArgs, restArgs] = dbMock.list.findMany.mock.calls.map((c) => c[0]);
    const [shared, activeOnly] = (activeArgs?.where?.AND ?? []) as Record<string, unknown>[];
    // Generic curated lists share the table; only sprints are cycles.
    expect(shared?.listType).toBe("SPRINT");
    expect(shared?.name).toEqual({ contains: "cycle", mode: "insensitive" });
    expect(shared?.workspace).toEqual({ is: buildWorkspaceAccessWhere(callerId) });
    expect(activeOnly).toEqual({ status: "ACTIVE" });
    expect(activeArgs?.take).toBe(5);

    const cycles = res.results.filter((r) => r.type === "cycle");
    expect(cycles.map((c) => c.id)).toEqual(["c20", "c22", "legacy"]);
    expect(cycles[0]?.url).toBe("/w/clear/products/clear/cycles/c20");
    expect(cycles[0]?.subtitle).toBe("CLEAR · ACTIVE · 2026-11-13 → 2026-11-25");
    // A workspace-shared cycle has no product route to point at.
    expect(cycles[2]?.url).toBeNull();
    expect(cycles[2]?.subtitle).toBe("COMPLETED");
    // The non-active query only fills what the active ones left of the limit.
    expect(restArgs?.where?.AND?.[1]).toEqual({ status: { not: "ACTIVE" } });
    expect(restArgs?.take).toBe(4);
  });

  it("keeps the active cycle when upcoming cycles alone would fill the limit", async () => {
    const cycle = (id: string, status: string, start: string) => ({
      id,
      name: `Cycle ${id}`,
      status,
      startDate: new Date(start),
      endDate: null,
      workspace: workspaceRef,
      product: { slug: "clear", name: "CLEAR" },
    });
    dbMock.list.findMany
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .mockResolvedValueOnce([cycle("20", "ACTIVE", "2026-11-13T00:00:00Z")] as any)
      .mockResolvedValueOnce(
        ["25", "24", "23", "22"].map((n) =>
          cycle(n, "PLANNED", `2027-0${Number(n) - 21}-01T00:00:00Z`),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ) as any,
      );

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "cycle", limit: 5 });

    const ids = res.results.filter((r) => r.type === "cycle").map((c) => c.id);
    expect(ids).toEqual(["20", "25", "24", "23", "22"]);
  });

  it("skips the second cycle query when active cycles fill the limit", async () => {
    dbMock.list.findMany.mockResolvedValueOnce(
      Array.from({ length: 2 }, (_, i) => ({
        id: `a${i}`,
        name: `Cycle ${i}`,
        status: "ACTIVE",
        startDate: null,
        endDate: null,
        workspace: workspaceRef,
        product: { slug: "clear", name: "CLEAR" },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      })) as any,
    );

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    await caller.search.global({ query: "cycle", limit: 2 });

    expect(dbMock.list.findMany).toHaveBeenCalledTimes(1);
  });

  it("workspace-scoped search filters projects/goals to the workspace for members", async () => {
    // Direct membership: not a guest, getWorkspaceMembership succeeds.
    dbMock.workspaceUser.findUnique.mockResolvedValue(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { userId: callerId, workspaceId, role: "member" } as any,
    );

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    await caller.search.global({ query: "brew", workspaceId });

    const projectWhere = dbMock.project.findMany.mock.calls[0]?.[0]?.where;
    expect(projectWhere?.workspaceId).toBe(workspaceId);
    // Members get the full access clause, not the guest-only clause.
    expect(projectWhere?.projectMembers).toBeUndefined();

    const goalWhere = dbMock.goal.findMany.mock.calls[0]?.[0]?.where;
    expect(goalWhere?.workspaceId).toBe(workspaceId);
  });

  it("workspace-scoped search returns no goals and only shared projects for guests", async () => {
    // No direct membership, no team membership, but a ProjectMember row:
    // the "guest" shape from isWorkspaceGuest.
    dbMock.workspaceUser.findUnique.mockResolvedValue(null);
    dbMock.teamUser.findFirst.mockResolvedValue(null);
    dbMock.projectMember.findFirst.mockResolvedValue(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "pm-1" } as any,
    );

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "brew", workspaceId });

    const projectWhere = dbMock.project.findMany.mock.calls[0]?.[0]?.where;
    expect(projectWhere?.projectMembers).toEqual({ some: { userId: callerId } });

    expect(dbMock.goal.findMany).not.toHaveBeenCalled();
    expect(res.results.filter((r) => r.type === "goal")).toEqual([]);
  });
});

describe("search router — global finds what the caller's agent created (mocked)", () => {
  let dbMock: DeepMockProxy<PrismaClient>;

  const AGENT = "agent-shadow-1";

  interface WorkspaceRow {
    members: { userId: string; role: string }[];
    teams: { members: { userId: string }[] }[];
  }

  interface ActionRow {
    id: string;
    name: string;
    status: string;
    workspaceId: string | null;
    workspace: WorkspaceRow | null;
    createdById: string;
    /** The creator's agent row: null for a person, the owner for a shadow user. */
    createdBy: { externalAgentShadow: { ownerId: string } | null };
    assignees: { userId: string }[];
    projectId: null;
    project: null;
  }

  /** The columns the action block of `search.global` selects. */
  interface ActionHit {
    id: string;
    name: string;
    kanbanStatus: null;
    workspace: typeof workspaceRef;
    project: null;
  }

  /** The workspace as the caller stands in it: `role` null means not a member. */
  const workspaceWhere = (role: string | null): WorkspaceRow => ({
    members: role ? [{ userId: callerId, role }] : [],
    teams: [],
  });

  /** What an MCP `actions.create` with no project and no assignee writes. */
  const agentAction = (ownerId: string, overrides: Partial<ActionRow> = {}): ActionRow => ({
    id: "a-paddle",
    name: "Open a Paddle account for the Venture Studio UG",
    status: "ACTIVE",
    workspaceId,
    workspace: workspaceWhere("owner"),
    createdById: AGENT,
    createdBy: { externalAgentShadow: { ownerId } },
    assignees: [],
    projectId: null,
    project: null,
    ...overrides,
  });

  /** Stand-in for Postgres: returns the rows the query's own `where` admits. */
  function stubActions(rows: ActionRow[]) {
    const findMany = dbMock.action.findMany as unknown as Mock<
      (args: { where: Record<string, unknown> }) => Promise<ActionHit[]>
    >;
    findMany.mockImplementation((args) =>
      Promise.resolve(
        rows
          .filter((r) => matchesWhere({ ...r }, args.where))
          .map((r) => ({
            id: r.id,
            name: r.name,
            kanbanStatus: null,
            workspace: workspaceRef,
            project: null,
          })),
      ),
    );
  }

  const actionIds = (res: { results: { type: string; id: string }[] }) =>
    res.results.filter((r) => r.type === "action").map((r) => r.id);

  beforeEach(() => {
    dbMock = getDbMock();
    mockReset(dbMock);
    stubEmptyResults(dbMock);
  });

  it("finds a project-less, unassigned action created by an agent the caller owns", async () => {
    stubActions([agentAction(callerId)]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });

    expect(actionIds(await caller.search.global({ query: "paddle", workspaceId }))).toEqual(["a-paddle"]);
    // The palette's "all workspaces" scope sends no workspaceId.
    expect(actionIds(await caller.search.global({ query: "paddle" }))).toEqual(["a-paddle"]);
  });

  it("stops finding it once the caller no longer belongs to the action's workspace", async () => {
    // Removed from the workspace (the agent leaves with its owner, ADR-0049):
    // the all-workspaces scope sends no workspaceId, so the access clause
    // alone has to keep the row out.
    stubActions([agentAction(callerId, { workspace: workspaceWhere(null) })]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });

    expect(actionIds(await caller.search.global({ query: "paddle" }))).toEqual([]);
    expect(actionIds(await caller.search.global({ query: "paddle", workspaceId }))).toEqual([]);
  });

  it("keeps it from everyone else: a project-less action stays personal", async () => {
    // Created by a teammate's agent, and by a teammate in person, in a
    // workspace the caller owns.
    stubActions([
      agentAction("someone-else"),
      agentAction("someone-else", {
        id: "a-human",
        createdById: "someone-else",
        createdBy: { externalAgentShadow: null },
      }),
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });

    expect(actionIds(await caller.search.global({ query: "paddle", workspaceId }))).toEqual([]);
  });

  it("still leaves out the owner's agent's DELETED and DRAFT actions", async () => {
    stubActions([
      agentAction(callerId, { id: "a-deleted", status: "DELETED" }),
      agentAction(callerId, { id: "a-draft", status: "DRAFT" }),
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });

    expect(actionIds(await caller.search.global({ query: "paddle", workspaceId }))).toEqual([]);
  });
});

describe("search router — global ticket search (mocked)", () => {
  let dbMock: DeepMockProxy<PrismaClient>;

  interface TicketRow {
    id: string;
    title: string;
    shortId: string | null;
    number: number;
    status: string;
    updatedAt: number;
    /** The only workspace the caller is a member of is `workspaceId`. */
    workspaceId: string;
  }

  const ticketRow = (
    id: string,
    title: string,
    shortId: string | null,
    number: number,
    ws = workspaceId,
    updatedAt = 0,
  ): TicketRow => ({ id, title, shortId, number, status: "BACKLOG", updatedAt, workspaceId: ws });

  const accessClause = () => ({
    product: { workspace: { is: buildWorkspaceAccessWhere(callerId) } },
  });

  /**
   * Stand-in for Postgres: honours the match clauses the search builds, and
   * hides tickets outside the caller's workspace only when the query carries
   * the access clause — so a search that dropped the scope would leak.
   */
  function matchesTicket(row: TicketRow, where: Record<string, unknown>): boolean {
    if (Array.isArray(where.OR)) {
      return (where.OR as Record<string, unknown>[]).some((w) => matchesTicket(row, w));
    }
    if (Array.isArray(where.AND)) {
      return (where.AND as Record<string, unknown>[]).every((w) => matchesTicket(row, w));
    }
    if ("product" in where) {
      expect(where).toEqual(accessClause());
      return row.workspaceId === workspaceId;
    }
    if (typeof where.number === "number") return row.number === where.number;
    const title = where.title as { contains?: string } | undefined;
    if (title?.contains !== undefined) {
      return row.title.toLowerCase().includes(title.contains.toLowerCase());
    }
    const shortId = where.shortId as { contains?: string; in?: string[] } | undefined;
    if (shortId?.in) return row.shortId !== null && shortId.in.includes(row.shortId);
    if (shortId?.contains !== undefined) {
      return (row.shortId ?? "").toLowerCase().includes(shortId.contains.toLowerCase());
    }
    return true;
  }

  function stubTickets(rows: TicketRow[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dbMock.ticket.findMany.mockImplementation(((args: any) => {
      const where = args.where as Record<string, unknown>;
      const hits = rows
        .filter((r) => matchesTicket(r, where))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, args.take as number)
        .map((r) => ({
          ...r,
          product: { slug: "exponential", name: "Exponential", workspace: workspaceRef },
        }));
      return Promise.resolve(hits);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any);
  }

  beforeEach(() => {
    dbMock = getDbMock();
    mockReset(dbMock);
    stubEmptyResults(dbMock);
  });

  // Six fresher tickets whose fallback shortIds contain both words, so a
  // plain `contains` search fills a 5-row page before reaching the one named.
  const decoys = Array.from({ length: 6 }, (_, i) =>
    ticketRow(`d${i}`, `Thunder work ${i}`, `snappy.thunder.${i}`, 100 + i, workspaceId, 10 + i),
  );
  const named = ticketRow("named", "Search doesn't find fun ids", "snappy.thunder", 42);

  it("finds the ticket an exact short ID names, first", async () => {
    stubTickets([...decoys, named]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "snappy.thunder", limit: 5 });

    const tickets = res.results.filter((r) => r.type === "ticket");
    expect(tickets[0]).toMatchObject({
      id: "named",
      subtitle: "snappy.thunder BACKLOG",
      url: "/w/clear/products/exponential/tickets/snappy.thunder",
    });
    expect(tickets).toHaveLength(5);
  });

  it("tolerates case, whitespace and either word order", async () => {
    stubTickets([...decoys, named]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    for (const query of ["  Snappy.THUNDER  ", "thunder snappy", "#42"]) {
      const res = await caller.search.global({ query, limit: 5 });
      expect(res.results.find((r) => r.type === "ticket")?.id, query).toBe("named");
    }
  });

  it("never returns a ticket the caller cannot see, even when the ID matches exactly", async () => {
    const hidden = ticketRow("hidden", "Someone else's ticket", "brave.otter", 7, "ws-other");
    stubTickets([hidden, named]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });

    const res = await caller.search.global({ query: "brave.otter" });
    expect(res.results.filter((r) => r.type === "ticket")).toEqual([]);
    // Both the exact-ID and the text query carried the access clause.
    expect(dbMock.ticket.findMany).toHaveBeenCalledTimes(2);
    for (const [args] of dbMock.ticket.findMany.mock.calls) {
      expect((args?.where?.AND as unknown[])[0]).toEqual(accessClause());
    }
  });

  it("still finds tickets by ordinary title text", async () => {
    stubTickets([...decoys, named]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "doesn't find fun" });
    expect(res.results.filter((r) => r.type === "ticket").map((r) => r.id)).toEqual(["named"]);
    // Title text names no ticket, so only the text query ran.
    expect(dbMock.ticket.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("search router — global: decisions, product research, CRM and people (mocked)", () => {
  let dbMock: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    dbMock = getDbMock();
    mockReset(dbMock);
    stubEmptyResults(dbMock);
  });

  it("finds a Decision by title, statement or D- label, gated like decision.list", async () => {
    dbMock.decision.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "d1", number: 42, title: null, statement: "Text place beats Dataminr location\nmore", status: "ACCEPTED", workspace: workspaceRef } as any,
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "d-0042", workspaceId });

    const where = dbMock.decision.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.AND).toEqual([
      buildDecisionAccessWhereAcrossWorkspaces(callerId),
      { workspaceId },
      {
        OR: [
          { title: { contains: "d-0042", mode: "insensitive" } },
          { statement: { contains: "d-0042", mode: "insensitive" } },
          { number: 42 },
        ],
      },
    ]);
    // An untitled Decision falls back to the first line of its statement.
    expect(res.results).toContainEqual({
      type: "decision",
      id: "d1",
      title: "Text place beats Dataminr location",
      subtitle: "D-0042 ACCEPTED",
      workspace: workspaceRef,
      url: "/w/clear/decisions/d/D-0042",
    });
  });

  it("does not match a Decision number for ordinary text", async () => {
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    await caller.search.global({ query: "place" });
    const where = dbMock.decision.findMany.mock.calls[0]?.[0]?.where;
    expect(JSON.stringify(where)).not.toContain('"number"');
  });

  it("finds ADRs for a person with edit rights, in enrolled repositories only", async () => {
    dbMock.adrDocument.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "adr1", title: "Markdown is canonical", number: 17, status: "ACCEPTED", repository: { workspace: workspaceRef } } as any,
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "markdown" });

    const where = dbMock.adrDocument.findMany.mock.calls[0]?.[0]?.where;
    expect(where).toMatchObject({
      deletedAt: null,
      repository: { workspace: buildWorkspaceWriteWhere(callerId), adrSyncConfigs: { some: {} } },
    });
    expect(res.results).toContainEqual({
      type: "adr",
      id: "adr1",
      title: "Markdown is canonical",
      subtitle: "ADR-0017 ACCEPTED",
      workspace: workspaceRef,
      url: "/w/clear/decisions/adr1",
    });
  });

  it("never searches ADRs for an agent: adr.list is for a person only", async () => {
    const caller = createMockCaller({ userId: callerId, db: dbMock, tokenType: "agent-context" });
    const res = await caller.search.global({ query: "markdown" });
    expect(dbMock.adrDocument.findMany).not.toHaveBeenCalled();
    expect(res.results.filter((r) => r.type === "adr")).toEqual([]);
  });

  it("finds active Pillars, insights, research and scopes behind the workspace gate", async () => {
    dbMock.tag.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "t1", name: "Reliability", slug: "reliability", workspace: workspaceRef } as any,
    ]);
    dbMock.featureScope.findMany.mockResolvedValue([
      {
        id: "s1",
        version: "V2",
        description: "Reliability dashboard for on-call",
        feature: { id: "f1", name: "Observability", product: { slug: "clear", workspace: workspaceRef } },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "reliab" });

    const gate = { is: buildWorkspaceAccessWhere(callerId) };
    expect(dbMock.tag.findMany.mock.calls[0]?.[0]?.where).toMatchObject({
      category: "pillar",
      archivedAt: null,
      workspace: gate,
    });
    expect(dbMock.insight.findMany.mock.calls[0]?.[0]?.where).toMatchObject({
      product: { workspace: gate },
      duplicateOfId: null,
    });
    expect(dbMock.research.findMany.mock.calls[0]?.[0]?.where).toMatchObject({ product: { workspace: gate } });
    expect(dbMock.featureScope.findMany.mock.calls[0]?.[0]?.where).toMatchObject({
      feature: { product: { workspace: gate } },
    });
    expect(res.results).toContainEqual({
      type: "pillar",
      id: "t1",
      title: "Reliability",
      subtitle: null,
      workspace: workspaceRef,
      url: "/w/clear/pillars/reliability",
    });
    expect(res.results).toContainEqual({
      type: "scope",
      id: "s1",
      title: "Reliability dashboard for on-call",
      subtitle: "Observability V2",
      workspace: workspaceRef,
      url: "/w/clear/products/clear/features/f1/scopes/s1",
    });
  });

  it("leaves a retrospective with no product unlinked", async () => {
    dbMock.retrospective.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "r1", title: "Cycle 21 retro", workspace: workspaceRef, product: { slug: "clear" } } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "r2", title: "Team retro", workspace: workspaceRef, product: null } as any,
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "retro" });
    const retros = res.results.filter((r) => r.type === "retrospective");
    expect(retros.map((r) => r.url)).toEqual(["/w/clear/products/clear/retrospectives/r1", null]);
  });

  it("finds the caller's own Resources, and keeps workspace-less ones in a workspace search", async () => {
    dbMock.resource.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "res1", title: "Shape Up", contentType: "web_page", workspace: null } as any,
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "shape", workspaceId });

    const and = dbMock.resource.findMany.mock.calls[0]?.[0]?.where?.AND as unknown[];
    // No workspace is visible in this mock, so nothing is shared: own rows only.
    expect(and[0]).toEqual({ userId: callerId });
    expect(and[1]).toEqual({ OR: [{ workspaceId }, { workspaceId: null }] });
    expect(and[2]).toMatchObject({ archivedAt: null });
    expect(res.results).toContainEqual({
      type: "resource",
      id: "res1",
      title: "Shape Up",
      subtitle: "web_page",
      workspace: null,
      url: "/knowledge-base/res1",
    });
  });

  it("gates deals by project access and CRM forms and automations by direct membership", async () => {
    dbMock.deal.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "deal1", title: "NRC renewal", projectId: "p9", stage: { name: "Proposal" }, workspace: workspaceRef } as any,
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "nrc" });

    expect(dbMock.deal.findMany.mock.calls[0]?.[0]?.where?.project).toEqual(buildProjectAccessWhere(callerId));
    const direct = { members: { some: { userId: callerId } } };
    expect(dbMock.form.findMany.mock.calls[0]?.[0]?.where?.workspace).toEqual(direct);
    expect(dbMock.workflowDefinition.findMany.mock.calls[0]?.[0]?.where).toMatchObject({
      workspace: direct,
      triggerType: "crm_contact_type",
    });
    expect(dbMock.collection.findMany.mock.calls[0]?.[0]?.where?.workspace).toEqual({
      is: buildWorkspaceAccessWhere(callerId),
    });
    expect(res.results).toContainEqual({
      type: "deal",
      id: "deal1",
      title: "NRC renewal",
      subtitle: "Proposal",
      workspace: workspaceRef,
      url: "/w/clear/crm/pipeline?pipeline=p9&deal=deal1",
    });
  });

  it("finds only the caller's teams, and only people who share a workspace with the caller", async () => {
    dbMock.user.findMany.mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "u2", name: "Andi", handle: "andi", isAgent: false } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { id: "u3", name: "Andi's Claude", handle: null, isAgent: true } as any,
    ]);
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.global({ query: "andi" });

    expect(dbMock.team.findMany.mock.calls[0]?.[0]?.where?.members).toEqual({ some: { userId: callerId } });
    const shared = { AND: [buildWorkspaceAccessWhere(callerId)] };
    const where = dbMock.user.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.OR).toEqual([
      { workspaceMemberships: { some: { workspace: shared } } },
      { teams: { some: { team: { workspace: { is: shared } } } } },
    ]);
    // The name is the only matched field: an email must never be searchable.
    expect(JSON.stringify(where)).not.toContain("email");
    expect(res.results.filter((r) => r.type === "person")).toEqual([
      { type: "person", id: "u2", title: "Andi", subtitle: null, workspace: null, url: "/people/andi" },
      { type: "person", id: "u3", title: "Andi's Claude", subtitle: "Agent", workspace: null, url: "/people/u3" },
    ]);
  });
});

describe("search router — knowledge (mocked)", () => {
  let dbMock: DeepMockProxy<PrismaClient>;

  const chunk = (
    sourceType: "transcription" | "resource" | "document" | "page",
    sourceId: string,
    similarity: number,
    extra: { url?: string; title?: string; content?: string } = {},
  ) => ({
    id: `c-${sourceId}-${similarity}`,
    content: extra.content ?? `content of ${sourceId}`,
    sourceType,
    sourceId,
    chunkIndex: 0,
    similarity,
    sourceTitle: extra.title ?? `Title ${sourceId}`,
    sourceMeta: { url: extra.url },
  });

  beforeEach(() => {
    dbMock = getDbMock();
    mockReset(dbMock);
    mockKnowledgeSearch.mockReset();
    mockKnowledgeSearch.mockResolvedValue([]);
    dbMock.workspaceUser.findUnique.mockResolvedValue(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { userId: callerId, workspaceId, role: "member" } as any,
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dbMock.workspace.findUnique.mockResolvedValue({ slug: "clear" } as any);
  });

  it("searches everything the caller may view: access per source, never 'chunks I authored'", async () => {
    const caller = createMockCaller({ userId: callerId, db: dbMock });
    await caller.search.knowledge({ query: "pricing", workspaceId, limit: 5 });

    expect(mockKnowledgeSearch).toHaveBeenCalledWith("pricing", {
      workspaceId,
      pageViewerId: callerId,
      transcriptionViewerId: callerId,
      resourceViewerId: callerId,
      // A person also finds Resources filed under Projects they are in (ADR-0082).
      resourceSharedWithViewer: true,
      sourceTypes: ["transcription", "resource", "page"],
      limit: 20,
    });
    expect(mockKnowledgeSearch.mock.calls[0]![1]).not.toHaveProperty("userId");
  });

  it("returns nothing, without embedding, for a non-member", async () => {
    dbMock.workspaceUser.findUnique.mockResolvedValue(null);
    dbMock.teamUser.findFirst.mockResolvedValue(null);

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.knowledge({ query: "pricing", workspaceId });

    expect(res.results).toEqual([]);
    expect(mockKnowledgeSearch).not.toHaveBeenCalled();
  });

  it("keeps each source's best chunk, routes it, and drops weak or routeless hits", async () => {
    mockKnowledgeSearch.mockResolvedValue([
      chunk("transcription", "m1", 0.62, { content: "We agreed  on\n tiered pricing" }),
      chunk("transcription", "m1", 0.55),
      chunk("page", "p1", 0.5),
      chunk("resource", "r1", 0.45, { url: "https://example.com/post" }),
      chunk("resource", "r2", 0.44, { url: "javascript:alert(1)" }),
      chunk("document", "d1", 0.4),
      chunk("page", "p2", 0.2),
    ]);

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.knowledge({ query: "pricing", workspaceId });

    expect(res.results.map((r) => [r.sourceType, r.sourceId, r.url, r.external])).toEqual([
      ["transcription", "m1", "/recording/m1", false],
      ["page", "p1", "/w/clear/pages/p1", false],
      ["resource", "r1", "https://example.com/post", true],
    ]);
    expect(res.results[0]?.snippet).toBe("We agreed on tiered pricing");
  });

  it("degrades to no results when the embedding call fails", async () => {
    mockKnowledgeSearch.mockRejectedValue(new Error("openai down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const caller = createMockCaller({ userId: callerId, db: dbMock });
    const res = await caller.search.knowledge({ query: "pricing", workspaceId });

    expect(res.results).toEqual([]);
  });
});
