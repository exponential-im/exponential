/**
 * Comments on a Decision, tested through the `decisionComment` tRPC router
 * with a mocked Prisma client: who may read and write the thread, that edit
 * and delete are author-only, and what is handed to the mention pipeline.
 *
 * Uses `vitest-mock-extended`'s `mockDeep<PrismaClient>()`. No real DB, ever
 * (see CLAUDE.md "Test database safety"). Mirrors decisionApprovals.test.ts.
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

vi.mock("~/server/utils/reportHandledErrorServer", () => ({ reportHandledErrorServer: vi.fn() }));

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

vi.mock("~/server/services/TranscriptionProcessingService", () => ({
  TranscriptionProcessingService: { generateDraftDecisions: vi.fn() },
}));

// The mention pipeline has its own tests; here it is a spy, run inline, so a
// test reads what the router handed it and nothing is delivered.
const emitDecisionCommentMention = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("~/server/services/notifications/emit/mentionAdapters", () => ({
  emitDecisionCommentMention,
}));
vi.mock("~/server/services/notifications/emit/emitAfterResponse", () => ({
  emitAfterResponse: (_area: string, emit: () => Promise<unknown>) => {
    void emit();
  },
}));

import { createMockCaller } from "~/test/trpc-helpers";

const USER_ID = "user-1";
const WORKSPACE_ID = "ws-1";
const DECISION_ID = "dec-1";

function caller(db: DeepMockProxy<PrismaClient>) {
  return createMockCaller({ userId: USER_ID, db: db as unknown as PrismaClient });
}

/** Satisfy requireWorkspaceMembership and the decision resolver at a workspace role. */
function withWorkspaceRole(db: DeepMockProxy<PrismaClient>, role: string | null) {
  db.workspaceUser.findUnique.mockResolvedValue(
    role ? ({ userId: USER_ID, workspaceId: WORKSPACE_ID, role } as never) : null,
  );
  db.workspace.findUnique.mockResolvedValue({ id: WORKSPACE_ID, ownerId: "someone-else" } as never);
}

/** The access subject of a confirmed, meeting-less, project-less decision. */
function subject(overrides: Record<string, unknown> = {}) {
  return {
    id: DECISION_ID,
    workspaceId: WORKSPACE_ID,
    projectId: null,
    reviewState: "CONFIRMED",
    transcriptionSession: null,
    ...overrides,
  };
}

function comment(overrides: Record<string, unknown> = {}) {
  return {
    id: "c-1",
    decisionId: DECISION_ID,
    body: "Why not the cheaper option?",
    createdById: USER_ID,
    createdAt: new Date("2026-12-10T09:00:00.000Z"),
    updatedAt: new Date("2026-12-10T09:00:00.000Z"),
    createdBy: { id: USER_ID, name: "James", image: null, isAgent: false },
    ...overrides,
  };
}

describe("decisionComment router", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = getDbMock();
    mockReset(db);
    emitDecisionCommentMention.mockClear();
  });

  describe("list", () => {
    it("returns the thread, oldest first, to a viewer", async () => {
      withWorkspaceRole(db, "viewer");
      db.decision.findFirst.mockResolvedValue(subject() as never);
      db.decisionComment.findMany.mockResolvedValue([comment()] as never);

      const rows = await caller(db).decisionComment.list({
        workspaceId: WORKSPACE_ID,
        decisionId: "D-0007",
      });

      expect(rows).toHaveLength(1);
      // A label resolves to the row id before the thread is read.
      expect(db.decisionComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { decisionId: DECISION_ID },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        }),
      );
    });

    it("hides a draft's thread from someone who may not confirm it", async () => {
      withWorkspaceRole(db, "viewer");
      db.decision.findFirst.mockResolvedValue(subject({ reviewState: "DRAFT" }) as never);

      await expect(
        caller(db).decisionComment.list({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(db.decisionComment.findMany).not.toHaveBeenCalled();
    });
  });

  describe("create", () => {
    it("lets a read-only viewer comment, and hands the body to the mention pipeline", async () => {
      withWorkspaceRole(db, "viewer");
      db.decision.findFirst.mockResolvedValue(subject() as never);
      db.decisionComment.create.mockResolvedValue(
        comment({ body: "@[Andi](user-2) thoughts?" }) as never,
      );

      const created = await caller(db).decisionComment.create({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        body: "@[Andi](user-2) thoughts?",
      });

      expect(created.id).toBe("c-1");
      expect(db.decisionComment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            decisionId: DECISION_ID,
            body: "@[Andi](user-2) thoughts?",
            createdById: USER_ID,
          },
        }),
      );
      expect(emitDecisionCommentMention).toHaveBeenCalledWith(
        expect.anything(),
        {
          decisionId: DECISION_ID,
          commentId: "c-1",
          commentContent: "@[Andi](user-2) thoughts?",
          commentAuthorId: USER_ID,
        },
      );
    });

    it("refuses someone outside the workspace", async () => {
      withWorkspaceRole(db, null);

      await expect(
        caller(db).decisionComment.create({
          workspaceId: WORKSPACE_ID,
          decisionId: DECISION_ID,
          body: "hello",
        }),
      ).rejects.toBeDefined();
      expect(db.decisionComment.create).not.toHaveBeenCalled();
    });

    it("refuses an empty comment", async () => {
      withWorkspaceRole(db, "member");
      await expect(
        caller(db).decisionComment.create({
          workspaceId: WORKSPACE_ID,
          decisionId: DECISION_ID,
          body: "",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
  });

  describe("update", () => {
    it("is author-only: someone else's comment reads as not found", async () => {
      // The lookup is scoped to the caller's own rows, so another author's
      // comment is simply absent.
      db.decisionComment.findFirst.mockResolvedValue(null);

      await expect(
        caller(db).decisionComment.update({ commentId: "c-other", body: "edited" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(db.decisionComment.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "c-other", createdById: USER_ID } }),
      );
      expect(db.decisionComment.update).not.toHaveBeenCalled();
    });

    it("saves the author's edit and passes the old body so nobody is pinged twice", async () => {
      withWorkspaceRole(db, "member");
      db.decisionComment.findFirst.mockResolvedValue({
        id: "c-1",
        body: "old",
        decision: subject(),
      } as never);
      db.decisionComment.update.mockResolvedValue(comment({ body: "new" }) as never);

      const updated = await caller(db).decisionComment.update({ commentId: "c-1", body: "new" });

      expect(updated.body).toBe("new");
      expect(emitDecisionCommentMention).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ commentContent: "new", previousContent: "old" }),
      );
    });

    it("refuses the author once they can no longer view the decision", async () => {
      withWorkspaceRole(db, null);
      db.decisionComment.findFirst.mockResolvedValue({
        id: "c-1",
        body: "old",
        decision: subject(),
      } as never);

      await expect(
        caller(db).decisionComment.update({ commentId: "c-1", body: "new" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(db.decisionComment.update).not.toHaveBeenCalled();
    });
  });

  describe("delete", () => {
    it("deletes the author's own comment", async () => {
      db.decisionComment.findFirst.mockResolvedValue({ id: "c-1" } as never);

      await expect(caller(db).decisionComment.delete({ commentId: "c-1" })).resolves.toEqual({
        success: true,
      });
      expect(db.decisionComment.delete).toHaveBeenCalledWith({ where: { id: "c-1" } });
    });

    it("refuses to delete someone else's comment", async () => {
      db.decisionComment.findFirst.mockResolvedValue(null);

      await expect(
        caller(db).decisionComment.delete({ commentId: "c-other" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(db.decisionComment.delete).not.toHaveBeenCalled();
    });
  });
});

