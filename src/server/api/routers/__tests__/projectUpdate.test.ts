/**
 * projectUpdate router: the posted Project update shown at the top of the
 * Overview's Status card. Mocked Prisma, same harness as
 * projectCaptureProjects.test.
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

import { createMockCaller } from "~/test/trpc-helpers";

let dbMock: DeepMockProxy<PrismaClient>;

beforeEach(() => {
  dbMock = getDbMock();
  mockReset(dbMock);
});

const creatorProject = {
  createdById: "user-1",
  teamId: null,
  workspaceId: null,
  isPublic: false,
  isRestricted: false,
};

describe("projectUpdate.add", () => {
  it("stores the update with the caller as its author", async () => {
    dbMock.project.findUnique.mockResolvedValue(creatorProject as never);
    dbMock.projectUpdate.create.mockResolvedValue({ id: "u1" } as never);

    const caller = createMockCaller({ userId: "user-1", db: dbMock });
    await caller.projectUpdate.add({
      projectId: "p1",
      content: "  Waiting on the partner's written yes.  ",
      health: "at-risk",
    });

    expect(dbMock.projectUpdate.create.mock.calls[0]![0]!.data).toEqual({
      projectId: "p1",
      authorId: "user-1",
      content: "Waiting on the partner's written yes.",
      health: "at-risk",
    });
  });

  it("refuses a caller who cannot reach the project", async () => {
    dbMock.project.findUnique.mockResolvedValue(null);

    const caller = createMockCaller({ userId: "stranger", db: dbMock });
    await expect(
      caller.projectUpdate.add({ projectId: "p1", content: "On track.", health: "on-track" }),
    ).rejects.toThrow();
    expect(dbMock.projectUpdate.create).not.toHaveBeenCalled();
  });

  it("refuses an empty update and an unknown health", async () => {
    const caller = createMockCaller({ userId: "user-1", db: dbMock });
    await expect(
      caller.projectUpdate.add({ projectId: "p1", content: "   ", health: "on-track" }),
    ).rejects.toThrow();
    await expect(
      caller.projectUpdate.add({ projectId: "p1", content: "Fine.", health: "great" as never }),
    ).rejects.toThrow();
    expect(dbMock.projectUpdate.create).not.toHaveBeenCalled();
  });
});

describe("projectUpdate.list", () => {
  it("returns the project's updates newest first", async () => {
    dbMock.project.findUnique.mockResolvedValue(creatorProject as never);
    dbMock.projectUpdate.findMany.mockResolvedValue([] as never);

    const caller = createMockCaller({ userId: "user-1", db: dbMock });
    await caller.projectUpdate.list({ projectId: "p1" });

    expect(dbMock.projectUpdate.findMany.mock.calls[0]![0]).toMatchObject({
      where: { projectId: "p1" },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
  });
});

describe("projectUpdate.delete", () => {
  it("only lets the author delete an update", async () => {
    dbMock.projectUpdate.findFirst.mockResolvedValue(null);

    const caller = createMockCaller({ userId: "someone-else", db: dbMock });
    await expect(caller.projectUpdate.delete({ updateId: "u1" })).rejects.toThrow(/not yours/);
    expect(dbMock.projectUpdate.findFirst.mock.calls[0]![0]!.where).toEqual({
      id: "u1",
      authorId: "someone-else",
    });
    expect(dbMock.projectUpdate.delete).not.toHaveBeenCalled();
  });

  it("refuses an author who can no longer reach the project", async () => {
    dbMock.projectUpdate.findFirst.mockResolvedValue({ id: "u1", projectId: "p1" } as never);
    dbMock.project.findUnique.mockResolvedValue(null);

    const caller = createMockCaller({ userId: "removed-member", db: dbMock });
    await expect(caller.projectUpdate.delete({ updateId: "u1" })).rejects.toThrow(/not yours/);
    expect(dbMock.projectUpdate.delete).not.toHaveBeenCalled();
  });

  it("deletes the author's own update on a project they can see", async () => {
    dbMock.projectUpdate.findFirst.mockResolvedValue({ id: "u1", projectId: "p1" } as never);
    dbMock.project.findUnique.mockResolvedValue(creatorProject as never);
    dbMock.projectUpdate.delete.mockResolvedValue({ id: "u1" } as never);

    const caller = createMockCaller({ userId: "user-1", db: dbMock });
    await caller.projectUpdate.delete({ updateId: "u1" });
    expect(dbMock.projectUpdate.delete).toHaveBeenCalledWith({ where: { id: "u1" } });
  });
});
