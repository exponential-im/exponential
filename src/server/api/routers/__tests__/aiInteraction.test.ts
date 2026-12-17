/**
 * Unit tests for storing a turn that a local agent worked (ADR-0091 §6):
 * `aiInteraction.logInteraction` with the `local-agent` platform.
 *
 * Uses `mockDeep<PrismaClient>()` — no real DB, ever. The project gate and the
 * other platforms are covered by `aiInteraction.integration.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TRPCError } from "@trpc/server";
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

const USER_ID = "user-1";

const localTurn = {
  platform: "local-agent" as const,
  sourceId: "key_1:session_1",
  conversationId: "conv_1",
  userMessage: "What is on today?",
  aiResponse: "Two meetings.",
  agentName: "Aria",
  model: "claude-sonnet-5-5",
  toolsUsed: ["list_actions"],
  tokenUsage: { prompt: 10, completion: 5, total: 15, cost: 0 },
  pageContextType: "project",
};

describe("aiInteraction.logInteraction — a local agent's turn", () => {
  let dbMock: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    dbMock = getDbMock();
    mockReset(dbMock);
    dbMock.aiInteractionHistory.create.mockResolvedValue({ id: "row_1" } as never);
  });

  afterEach(() => vi.unstubAllEnvs());

  const caller = () => createMockCaller({ userId: USER_ID, db: dbMock });

  it("stores the turn for the caller, with the device and the CLI session", async () => {
    dbMock.workspaceUser.findUnique.mockResolvedValue({ role: "member", workspaceId: "ws_1" } as never);

    const result = await caller().aiInteraction.logInteraction({
      ...localTurn,
      workspaceId: "ws_1",
      systemUserId: "somebody-else",
    });

    expect(result).toEqual({ success: true, interactionId: "row_1" });
    expect(dbMock.aiInteractionHistory.create.mock.calls[0]?.[0].data).toMatchObject({
      platform: "local-agent",
      sourceId: "key_1:session_1",
      conversationId: "conv_1",
      systemUserId: USER_ID,
      workspaceId: "ws_1",
      toolsUsed: ["list_actions"],
      pageContextType: "project",
    });
  });

  it("records it as own-key usage at no cost, on an install that meters", async () => {
    vi.stubEnv("BILLING_MODE", "meter");
    dbMock.workspaceUser.findUnique.mockResolvedValue({ role: "member", workspaceId: "ws_1" } as never);
    dbMock.$transaction.mockResolvedValue([] as never);

    await caller().aiInteraction.logInteraction({ ...localTurn, workspaceId: "ws_1" });

    expect(dbMock.usageEvent.create.mock.calls.map(([call]) => call.data)).toEqual([
      {
        workspaceId: "ws_1",
        source: "CHAT",
        modelId: "claude-sonnet-5-5",
        costMicros: 0,
        onOwnKey: true,
        refId: "row_1",
      },
    ]);
    expect(dbMock.workspaceUsagePeriod.upsert).not.toHaveBeenCalled();
  });

  it("records no usage for another platform: its own route meters it", async () => {
    vi.stubEnv("BILLING_MODE", "meter");

    await caller().aiInteraction.logInteraction({ platform: "direct", userMessage: "Hi", aiResponse: "Hello." });

    expect(dbMock.usageEvent.create).not.toHaveBeenCalled();
  });

  it("refuses a workspace the caller is not in", async () => {
    dbMock.workspaceUser.findUnique.mockResolvedValue(null);
    dbMock.teamUser.findFirst.mockResolvedValue(null);

    await expect(
      caller().aiInteraction.logInteraction({ ...localTurn, workspaceId: "ws_other" }),
    ).rejects.toThrow(TRPCError);
    expect(dbMock.aiInteractionHistory.create).not.toHaveBeenCalled();
  });
});

describe("aiInteraction.getConversationDevice", () => {
  let dbMock: DeepMockProxy<PrismaClient>;
  const caller = () => createMockCaller({ userId: USER_ID, db: dbMock });

  beforeEach(() => {
    dbMock = getDbMock();
    mockReset(dbMock);
  });

  it("is the device of the caller's last local turn in the conversation", async () => {
    dbMock.aiInteractionHistory.findFirst.mockResolvedValue({
      platform: "local-agent",
      sourceId: "key_1:session_1",
    } as never);

    const result = await caller().aiInteraction.getConversationDevice({ conversationId: "conv_1" });

    expect(result).toEqual({ deviceKeyId: "key_1" });
    expect(dbMock.aiInteractionHistory.findFirst.mock.calls[0]?.[0]).toMatchObject({
      where: { conversationId: "conv_1", systemUserId: USER_ID, platform: "local-agent" },
      orderBy: { createdAt: "desc" },
    });
  });

  it("is null for a conversation no local agent has worked", async () => {
    dbMock.aiInteractionHistory.findFirst.mockResolvedValue(null);

    expect(await caller().aiInteraction.getConversationDevice({ conversationId: "conv_1" })).toEqual({
      deviceKeyId: null,
    });
  });
});
