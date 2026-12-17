/**
 * `externalAgent.list` shows each agent's OAuth connections (hosted MCP Agent
 * PRD, D11), so Settings → Agents can label an agent "Connected with OAuth"
 * and say when the app last used it. Mocked Prisma, no real DB.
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

const PERSON = "user-person";
let db: DeepMockProxy<PrismaClient>;

const CONNECTED_AT = new Date("2026-12-01T10:00:00.000Z");
const USED_AT = new Date("2026-12-17T09:30:00.000Z");

beforeEach(() => {
  db = getDbMock();
  mockReset(db);
  db.user.findUnique.mockResolvedValue({ isAgent: false } as never);
  db.externalAgent.findMany.mockResolvedValue([
    {
      id: "agent-1",
      name: "Claude",
      description: null,
      createdAt: CONNECTED_AT,
      shadowUserId: "shadow-1",
      assistant: null,
      keys: [],
      shadowUser: { id: "shadow-1", image: null, workspaceMemberships: [] },
      oauthConnections: [
        { id: "conn-1", clientName: "Claude", createdAt: CONNECTED_AT, lastUsedAt: USED_AT, disconnectedAt: null },
      ],
    },
  ] as never);
});

describe("externalAgent.list", () => {
  it("returns each agent's OAuth connections: client, connected, last used, disconnected", async () => {
    const caller = createMockCaller({ userId: PERSON, db: db as unknown as PrismaClient });

    const [agent] = await caller.externalAgent.list();

    expect(agent?.connections).toEqual([
      { id: "conn-1", clientName: "Claude", createdAt: CONNECTED_AT, lastUsedAt: USED_AT, disconnectedAt: null },
    ]);
    expect(db.externalAgent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ownerId: PERSON },
        include: expect.objectContaining({
          oauthConnections: {
            orderBy: { createdAt: "asc" },
            select: { id: true, clientName: true, createdAt: true, lastUsedAt: true, disconnectedAt: true },
          },
        }) as unknown,
      }),
    );
  });
});
