/**
 * Unit tests for giving a workspace to the caller's own agents outside
 * Settings → Agents (ADR-0049): `externalAgent.workspaceGrantOptions`,
 * `externalAgent.grantToWorkspace` (Invite Member) and `workspace.create`'s
 * `agentIds` (the "Give these agents access" list).
 *
 * Uses `vitest-mock-extended`'s `mockDeep<PrismaClient>()` — no real DB, ever
 * (see CLAUDE.md "Test database safety").
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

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

vi.mock("openai", () => ({
  default: class MockOpenAI {
    constructor(_opts?: unknown) {
      // intentionally empty
    }
  },
}));

vi.mock("next-auth", () => ({
  default: () => ({ auth: () => null, handlers: {}, signIn: vi.fn(), signOut: vi.fn() }),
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

const dbHolder: { current: DeepMockProxy<PrismaClient> | null } = { current: null };
function getDbMock(): DeepMockProxy<PrismaClient> {
  if (!dbHolder.current) dbHolder.current = mockDeep<PrismaClient>();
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

import { createMockCaller } from "~/test/trpc-helpers";

const OWNER_ID = "owner-1";

function caller(db: DeepMockProxy<PrismaClient>) {
  return createMockCaller({ userId: OWNER_ID, db: db as unknown as PrismaClient });
}

let db: DeepMockProxy<PrismaClient>;

beforeEach(() => {
  db = getDbMock();
  mockReset(db);
  // The caller is a person: humanOnlyProcedure reads `isAgent`.
  db.user.findUnique.mockResolvedValue({ isAgent: false } as never);
  db.$transaction.mockResolvedValue([] as never);
});

describe("externalAgent.workspaceGrantOptions", () => {
  beforeEach(() => {
    db.externalAgent.findMany.mockResolvedValue([
      {
        id: "agent-1",
        name: "James (desktop)",
        assistant: null,
        shadowUser: {
          image: null,
          workspaceMemberships: [{ workspaceId: "ws-1" }, { workspaceId: "ws-2" }],
        },
      },
      {
        id: "agent-2",
        name: "Zoe",
        assistant: { id: "assistant-1" },
        shadowUser: { image: "zoe.png", workspaceMemberships: [{ workspaceId: "ws-3" }] },
      },
    ] as never);
    db.workspaceUser.findMany.mockResolvedValue([
      { workspaceId: "ws-1", role: "owner" },
      { workspaceId: "ws-2", role: "member" },
      { workspaceId: "ws-3", role: "member" },
      { workspaceId: "ws-view", role: "viewer" },
    ] as never);
  });

  it("lists only the caller's own agents, with what Invite Member needs", async () => {
    const result = await caller(db).externalAgent.workspaceGrantOptions({ workspaceId: "ws-3" });

    expect(db.externalAgent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ownerId: OWNER_ID } }),
    );
    expect(result.canDelegate).toBe(true);
    expect(result.agents).toEqual([
      {
        id: "agent-1",
        name: "James (desktop)",
        image: null,
        isAssistant: false,
        inWorkspace: false,
        inMostWorkspaces: true,
      },
      {
        id: "agent-2",
        name: "Zoe",
        image: "zoe.png",
        isAssistant: true,
        inWorkspace: true,
        inMostWorkspaces: false,
      },
    ]);
  });

  it("says the caller cannot delegate a workspace they only view", async () => {
    const result = await caller(db).externalAgent.workspaceGrantOptions({ workspaceId: "ws-view" });
    expect(result.canDelegate).toBe(false);
  });

  it("works with no workspace, for the create form", async () => {
    const result = await caller(db).externalAgent.workspaceGrantOptions();
    expect(result.canDelegate).toBe(true);
    expect(result.agents.every((a) => !a.inWorkspace)).toBe(true);
  });
});

describe("externalAgent.grantToWorkspace", () => {
  it("grants the caller's agent the workspace at role member", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { id: "agent-1", name: "James (desktop)", shadowUserId: "shadow-1" },
    ] as never);
    db.workspaceUser.findMany.mockResolvedValue([
      { userId: OWNER_ID, workspaceId: "ws-1", role: "admin" },
    ] as never);

    const result = await caller(db).externalAgent.grantToWorkspace({
      workspaceId: "ws-1",
      agentIds: ["agent-1"],
    });

    expect(result).toEqual({ granted: [{ id: "agent-1", name: "James (desktop)" }] });
    expect(db.workspaceUser.upsert).toHaveBeenCalledWith({
      where: { userId_workspaceId: { userId: "shadow-1", workspaceId: "ws-1" } },
      create: { userId: "shadow-1", workspaceId: "ws-1", role: "member" },
      update: { role: "member" },
    });
  });

  it("refuses someone else's agent and writes nothing", async () => {
    db.externalAgent.findMany.mockResolvedValue([] as never);

    await expect(
      caller(db).externalAgent.grantToWorkspace({ workspaceId: "ws-1", agentIds: ["agent-x"] }),
    ).rejects.toThrow(/Agent not found/);
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
  });

  it("refuses an agent principal: agents cannot manage agents", async () => {
    db.user.findUnique.mockResolvedValue({ isAgent: true } as never);

    await expect(
      caller(db).externalAgent.grantToWorkspace({ workspaceId: "ws-1", agentIds: ["agent-1"] }),
    ).rejects.toThrow();
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
  });
});

describe("workspace.create with agentIds", () => {
  const input = { name: "Lea Walloschke", slug: "lea-walloschke" };

  beforeEach(() => {
    db.workspace.findUnique.mockResolvedValue(null);
    db.workspace.create.mockResolvedValue({ id: "ws-new", slug: "lea-walloschke", members: [] } as never);
    // Interactive transaction: run the callback against the same mock.
    db.$transaction.mockImplementation((async (fn: (tx: PrismaClient) => unknown) =>
      fn(db as unknown as PrismaClient)) as never);
  });

  it("creates the workspace, then gives it to the chosen agents at role member", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { id: "agent-1", name: "James (desktop)", shadowUserId: "shadow-1" },
      { id: "agent-2", name: "Hosted MCP", shadowUserId: "shadow-2" },
    ] as never);
    // The caller owns the new workspace, so the delegation check passes.
    db.workspaceUser.findMany.mockResolvedValue([
      { userId: OWNER_ID, workspaceId: "ws-new", role: "owner" },
    ] as never);

    await caller(db).workspace.create({ ...input, agentIds: ["agent-1", "agent-2"] });

    expect(db.workspace.create).toHaveBeenCalledTimes(1);
    // Creation and grant are one transaction, and the agents are looked up once.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.externalAgent.findMany).toHaveBeenCalledTimes(1);
    expect(db.workspaceUser.findMany).toHaveBeenCalledWith({
      where: { userId: OWNER_ID, workspaceId: { in: ["ws-new"] } },
    });
    expect(db.workspaceUser.upsert).toHaveBeenCalledTimes(2);
    for (const shadowUserId of ["shadow-1", "shadow-2"]) {
      expect(db.workspaceUser.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: { userId: shadowUserId, workspaceId: "ws-new", role: "member" },
        }),
      );
    }
  });

  it("fails inside the creating transaction when the grant fails, so no workspace is left", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { id: "agent-1", name: "James (desktop)", shadowUserId: "shadow-1" },
    ] as never);
    db.workspaceUser.findMany.mockResolvedValue([
      { userId: OWNER_ID, workspaceId: "ws-new", role: "owner" },
    ] as never);
    db.workspaceUser.upsert.mockRejectedValue(new Error("connection reset"));
    // Record what ran inside the transaction callback.
    const insideTx: string[] = [];
    db.$transaction.mockImplementation((async (fn: (tx: PrismaClient) => unknown) => {
      insideTx.push("begin");
      try {
        return await fn(db as unknown as PrismaClient);
      } finally {
        insideTx.push(db.workspace.create.mock.calls.length > 0 ? "created" : "none");
      }
    }) as never);

    await expect(
      caller(db).workspace.create({ ...input, agentIds: ["agent-1"] }),
    ).rejects.toThrow(/connection reset/);

    // The create ran inside the transaction that the failed grant aborts.
    expect(insideTx).toEqual(["begin", "created"]);
    expect(db.workspace.create).toHaveBeenCalledTimes(1);
  });

  it("refuses an agent the caller does not own before creating anything", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { id: "agent-1", name: "James (desktop)", shadowUserId: "shadow-1" },
    ] as never);

    await expect(
      caller(db).workspace.create({ ...input, agentIds: ["agent-1", "someone-elses"] }),
    ).rejects.toThrow(/Agent not found/);

    expect(db.workspace.create).not.toHaveBeenCalled();
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ["Zoe's agent-context token", "agent-context"],
    ["a chat gateway token", "whatsapp-gateway"],
  ])("refuses agentIds from %s, before creating anything", async (_label, tokenType) => {
    const asAgentForHuman = createMockCaller({
      userId: OWNER_ID,
      db: db as unknown as PrismaClient,
      tokenType,
    });

    await expect(
      asAgentForHuman.workspace.create({ ...input, agentIds: ["agent-1"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(db.workspace.create).not.toHaveBeenCalled();
    expect(db.externalAgent.findMany).not.toHaveBeenCalled();
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
  });

  it("refuses agentIds from an agent principal, before creating anything", async () => {
    db.user.findUnique.mockResolvedValue({ isAgent: true } as never);
    db.externalAgent.findUnique.mockResolvedValue({ id: "agent-9", ownerId: "someone" } as never);

    await expect(
      caller(db).workspace.create({ ...input, agentIds: ["agent-1"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(db.workspace.create).not.toHaveBeenCalled();
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
  });

  it("still lets Zoe create a workspace when no agents are asked for", async () => {
    const asZoe = createMockCaller({
      userId: OWNER_ID,
      db: db as unknown as PrismaClient,
      tokenType: "agent-context",
    });

    await asZoe.workspace.create(input);

    expect(db.workspace.create).toHaveBeenCalledTimes(1);
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
  });

  it("creates a workspace with no agents as before", async () => {
    await caller(db).workspace.create(input);

    expect(db.workspace.create).toHaveBeenCalledTimes(1);
    expect(db.externalAgent.findMany).not.toHaveBeenCalled();
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
  });
});
