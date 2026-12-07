/**
 * Required approvers on a Decision (ADR-0090), tested through the `decision`
 * tRPC router with a mocked Prisma client: what the caller sees (the returned
 * value, the thrown code and message) and which writes were made.
 *
 * Uses `vitest-mock-extended`'s `mockDeep<PrismaClient>()`. No real DB, ever
 * (see CLAUDE.md "Test database safety"). Mirrors decision.test.ts.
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

const emitOutboundPost = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock("~/server/services/outboundPosts/emit", () => ({ emitOutboundPost }));
const kickOutboundPostsForSubject = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("~/server/services/outboundPosts/deliver", () => ({ kickOutboundPostsForSubject }));
// The emit pipeline has its own tests (decisionApprovalNotification.test.ts);
// here it is a spy, so a test reads what was emitted and nothing is delivered.
const emitNotification = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock("~/server/services/notifications/emit/emitNotification", () => ({ emitNotification }));

import { createMockCaller } from "~/test/trpc-helpers";
import {
  approvalSummary,
  awaitingMyApprovalWhere,
  canRemoveApprover,
  respondToApproval,
  type ResolvedApprover,
} from "~/server/services/decisions/decisionApprovals";

/** The caller: a person who is a named approver unless a test says otherwise. */
const USER_ID = "user-1";
const OTHER_ID = "user-2";
const WORKSPACE_ID = "ws-1";
const DECISION_ID = "dec-1";

type ApproverState = "PENDING" | "APPROVED" | "DECLINED";

/** One `DecisionApprover` row as the service selects it. */
function approver(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "appr-1",
    decisionId: DECISION_ID,
    userId: USER_ID as string | null,
    positionId: null as string | null,
    label: "James",
    state: "PENDING" as ApproverState,
    respondedAt: null,
    comment: null,
    requestedAt: new Date("2026-12-01T09:00:00.000Z") as Date | null,
    addedById: OTHER_ID,
    respondedBy: null,
    position: null as { id: string; holders: Array<{ workspaceUser: { userId: string; user: { isAgent: boolean } } }> } | null,
    ...overrides,
  };
}

const POSITION_ID = "pos-1";

/** A row naming the Project Lead Position, held by the given people and agents. */
function positionApprover(
  holders: Array<{ userId: string; isAgent?: boolean }>,
  overrides: Partial<Record<string, unknown>> = {},
) {
  return approver({
    id: "appr-pos",
    userId: null,
    positionId: POSITION_ID,
    label: "Project Lead",
    position: {
      id: POSITION_ID,
      holders: holders.map((holder) => ({
        workspaceUser: { userId: holder.userId, user: { isAgent: holder.isAgent ?? false } },
      })),
    },
    ...overrides,
  });
}

function caller(db: DeepMockProxy<PrismaClient>, tokenType?: string) {
  return createMockCaller({ userId: USER_ID, db: db as unknown as PrismaClient, tokenType });
}

/** Satisfy requireWorkspaceMembership and the decision resolver at a workspace role. */
function withWorkspaceRole(db: DeepMockProxy<PrismaClient>, role: string | null) {
  db.workspaceUser.findUnique.mockResolvedValue(
    role ? ({ userId: USER_ID, workspaceId: WORKSPACE_ID, role } as never) : null,
  );
  db.workspace.findUnique.mockResolvedValue({ id: WORKSPACE_ID, ownerId: "someone-else" } as never);
}

/** Who is still a member of the workspace, for `filterWorkspaceMembers`. */
function withMembers(db: DeepMockProxy<PrismaClient>, userIds: string[]) {
  db.workspaceUser.findMany.mockImplementation(((args: { where: { userId?: { in: string[] } } }) =>
    Promise.resolve(
      (args.where.userId?.in ?? []).filter((id) => userIds.includes(id)).map((userId) => ({ userId })),
    )) as never);
  db.teamUser.findMany.mockResolvedValue([] as never);
}

/**
 * The approval notifications emitted so far, as their subjects plus the actor.
 * Emits run after the response and load the pipeline on first use, so wait
 * for both before reading.
 */
async function emittedApprovals() {
  await vi.dynamicImportSettled();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return emitNotification.mock.calls.map((call) => {
    const input = call[0] as { category: string; actorUserId: string | null; subject: Record<string, unknown> };
    expect(input.category).toBe("decision_approval");
    return { actorUserId: input.actorUserId, ...input.subject };
  });
}

/** Run the `$transaction` callback against the same mock. */
function withTransaction(db: DeepMockProxy<PrismaClient>) {
  db.$transaction.mockImplementation((async (fn: (tx: PrismaClient) => Promise<unknown>) =>
    fn(db as unknown as PrismaClient)) as never);
}

/**
 * A confirmed, proposed, meeting-less, project-less decision with the given
 * approver rows. The router's subject load and the service's own read both
 * go through `decision.findFirst` and see the same row.
 */
function withDecision(
  db: DeepMockProxy<PrismaClient>,
  approvers: Array<ReturnType<typeof approver>>,
  overrides: Record<string, unknown> = {},
) {
  const row = {
    id: DECISION_ID,
    workspaceId: WORKSPACE_ID,
    number: 7,
    title: null,
    statement: "An AI classifier decides whether an item can raise an Alert",
    status: "PROPOSED",
    reviewState: "CONFIRMED",
    decidedAt: null,
    ownerId: null as string | null,
    createdById: OTHER_ID,
    createdBy: { isAgent: false },
    supersededById: null,
    source: "MANUAL",
    transcriptionSessionId: null,
    transcriptionSession: null,
    projectId: null,
    deciders: [],
    approvers,
    ...overrides,
  };
  // A read hands back a snapshot, as the database would: a later write to
  // `row` must not change what the service already read.
  db.decision.findFirst.mockImplementation(((args: { where: { id?: string } }) =>
    Promise.resolve(args.where.id === row.id ? { ...row } : null)) as never);
  db.decision.findUniqueOrThrow.mockResolvedValue({ ...row, supersededBy: null, supersedes: [] } as never);
  // Reads of the approver table: the detail view takes every row, the gate
  // only the rows not yet approved, with the decision's state alongside.
  db.decisionApprover.findMany.mockImplementation(((args: { where: { state?: string | { not?: string } } }) =>
    Promise.resolve(
      approvers
        .filter((a) => {
          const { state } = args.where;
          return typeof state === "string" ? a.state === state : a.state !== state?.not;
        })
        .map((a) => ({
          ...a,
          decision: { workspaceId: row.workspaceId, status: row.status, reviewState: row.reviewState },
        })),
    )) as never);
  return row;
}

describe("decision approvals (ADR-0090)", () => {
  let db: DeepMockProxy<PrismaClient>;
  const PERSON = { id: USER_ID, name: "James", email: "james@example.test", isAgent: false };

  beforeEach(() => {
    db = getDbMock();
    mockReset(db);
    emitOutboundPost.mockClear();
    kickOutboundPostsForSubject.mockClear();
    emitNotification.mockClear();
    db.workspaceActivityEvent.create.mockResolvedValue({} as never);
    withTransaction(db);
    withMembers(db, [USER_ID, OTHER_ID]);
    // The caller is a person: humanOnlyProcedure and the principal resolver read this.
    db.user.findUnique.mockResolvedValue(PERSON as never);
    db.decisionDecider.findMany.mockResolvedValue([] as never);
    db.decisionApprover.updateMany.mockResolvedValue({ count: 1 } as never);
    db.decisionApprover.count.mockResolvedValue(0 as never);
    db.decision.updateMany.mockResolvedValue({ count: 1 } as never);
  });

  describe("naming approvers", () => {
    const PAT = { id: OTHER_ID, name: "Pat Reviewer", email: "pat@example.test", isAgent: false };

    it("names a member on a proposed decision and starts their response window", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      db.user.findMany.mockResolvedValue([PAT] as never);

      const result = await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ userId: OTHER_ID }],
      });

      expect(result).toEqual({ added: 1, removed: 0 });
      const { data } = db.decisionApprover.createMany.mock.calls[0]![0] as { data: Array<Record<string, unknown>> };
      expect(data).toEqual([
        {
          decisionId: DECISION_ID,
          userId: OTHER_ID,
          positionId: null,
          label: "Pat Reviewer",
          requestedAt: expect.any(Date) as Date,
          addedById: USER_ID,
        },
      ]);
    });

    it("an approver added while the decision becomes proposed still gets a response window", async () => {
      withWorkspaceRole(db, "member");
      // The first reads see an open question; by the time the write holds the
      // lock it has been proposed, so approvals are open.
      const row = withDecision(db, [], { status: "OPEN" });
      db.decision.findFirst.mockImplementation(((args: { select?: Record<string, unknown> }) => {
        const keys = Object.keys(args.select ?? {}).sort().join(",");
        return Promise.resolve(
          keys === "reviewState,status" ? { status: "PROPOSED", reviewState: "CONFIRMED" } : { ...row },
        );
      }) as never);
      db.user.findMany.mockResolvedValue([PAT] as never);

      await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ userId: OTHER_ID }],
      });

      const { data } = db.decisionApprover.createMany.mock.calls[0]![0] as { data: Array<Record<string, unknown>> };
      expect(data[0]).toMatchObject({ userId: OTHER_ID, requestedAt: expect.any(Date) as Date });
    });

    it("names an approver on an open question without asking them yet", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [], { status: "OPEN" });
      db.user.findMany.mockResolvedValue([PAT] as never);

      await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ userId: OTHER_ID }],
      });

      const { data } = db.decisionApprover.createMany.mock.calls[0]![0] as { data: Array<Record<string, unknown>> };
      expect(data[0]).toMatchObject({ userId: OTHER_ID, requestedAt: null });
    });

    it("refuses someone who is not a member of the workspace", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      withMembers(db, [USER_ID]);
      db.user.findMany.mockResolvedValue([PAT] as never);

      await expect(
        caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, add: [{ userId: OTHER_ID }] }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Approver not found in this workspace" });
      expect(db.decisionApprover.createMany).not.toHaveBeenCalled();
    });

    it("refuses an agent account: it could never approve", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      db.user.findMany.mockResolvedValue([{ ...PAT, name: "Travel researcher", isAgent: true }] as never);

      await expect(
        caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, add: [{ userId: OTHER_ID }] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/Travel researcher is an agent/) as string });
      expect(db.decisionApprover.createMany).not.toHaveBeenCalled();
    });

    it("naming someone who is already an approver changes nothing", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ userId: OTHER_ID, label: "Pat Reviewer" })]);

      const result = await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ userId: OTHER_ID }],
      });

      expect(result).toEqual({ added: 0, removed: 0 });
      expect(db.decisionApprover.createMany).not.toHaveBeenCalled();
    });

    it("removes an approver by row id", async () => {
      withWorkspaceRole(db, "admin");
      withDecision(db, [approver({ userId: OTHER_ID, label: "Pat Reviewer" })]);

      const result = await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        remove: ["appr-1"],
      });

      expect(result).toEqual({ added: 0, removed: 1 });
      expect(db.decisionApprover.deleteMany).toHaveBeenCalledWith({
        where: { decisionId: DECISION_ID, id: { in: ["appr-1"] } },
      });
    });

    it("a workspace viewer may not name approvers", async () => {
      withWorkspaceRole(db, "viewer");
      withDecision(db, []);

      await expect(
        caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, add: [{ userId: OTHER_ID }] }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(db.decisionApprover.createMany).not.toHaveBeenCalled();
    });
  });

  describe("approving", () => {
    it("the last approval accepts the decision: status, decided date, decider, activity and one post", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);

      const result = await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "APPROVE",
      });

      expect(result).toEqual({ decisionId: DECISION_ID, state: "APPROVED", accepted: true });
      // The row moves from the state that was read, never blindly.
      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { id: "appr-1", state: "PENDING", requestedAt: new Date("2026-12-01T09:00:00.000Z") },
        data: { state: "APPROVED", respondedById: USER_ID, respondedAt: expect.any(Date) as Date, comment: null },
      });
      // The approver becomes a decider.
      expect(db.decisionDecider.create).toHaveBeenCalledWith({
        data: { decisionId: DECISION_ID, userId: USER_ID, name: "James", email: "james@example.test" },
      });
      // Accepted only if still confirmed and proposed, with the date stamped.
      expect(db.decision.updateMany).toHaveBeenCalledWith({
        where: { id: DECISION_ID, workspaceId: WORKSPACE_ID, reviewState: "CONFIRMED", status: "PROPOSED" },
        data: { status: "ACCEPTED", decidedAt: expect.any(Date) as Date },
      });
      expect(db.workspaceActivityEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ entityType: "decision", entityId: DECISION_ID, action: "accepted" }) as unknown,
        }),
      );
      expect(emitOutboundPost).toHaveBeenCalledTimes(1);
      expect(emitOutboundPost).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ kind: "decision", subjectId: DECISION_ID, event: "accepted", actorIsAgent: false }),
      );
      expect(kickOutboundPostsForSubject).toHaveBeenCalledWith(db, { kind: "decision", subjectId: DECISION_ID });
    });

    it("an approval that is not the last one records the answer and leaves the decision proposed", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver(), approver({ id: "appr-2", userId: OTHER_ID, label: "Pat Reviewer" })]);
      db.decisionApprover.count.mockResolvedValue(1 as never);

      const result = await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "APPROVE",
      });

      expect(result.accepted).toBe(false);
      expect(db.decisionApprover.updateMany).toHaveBeenCalledTimes(1);
      expect(db.decisionDecider.create).toHaveBeenCalled();
      expect(db.decision.updateMany).not.toHaveBeenCalled();
      // The answer is logged; an acceptance is not.
      expect(db.workspaceActivityEvent.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ action: "accepted" }) as unknown }),
      );
      expect(emitOutboundPost).not.toHaveBeenCalled();
    });

    it("keeps a decided date that was already set, and does not seat a decider twice", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()], { decidedAt: new Date("2026-11-20T00:00:00.000Z") });
      db.decisionDecider.findMany.mockResolvedValue([
        { id: "decider-1", userId: USER_ID, email: "james@example.test", user: { isAgent: false } },
      ] as never);

      await caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" });

      expect(db.decisionDecider.create).not.toHaveBeenCalled();
      expect(db.decision.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: "ACCEPTED" } }),
      );
    });

    it("an approver replaces an agent that was named as decider", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);
      db.decisionDecider.findMany.mockResolvedValue([
        { id: "decider-agent", userId: "agent-user", email: null, user: { isAgent: true } },
      ] as never);

      await caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" });

      expect(db.decisionDecider.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["decider-agent"] } } });
      expect(db.decisionDecider.create).toHaveBeenCalled();
    });

    it("a workspace viewer named as approver can approve: view access is enough", async () => {
      withWorkspaceRole(db, "viewer");
      withDecision(db, [approver()]);

      const result = await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "APPROVE",
      });
      expect(result.accepted).toBe(true);
    });

    it("refuses someone who is not a required approver", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ userId: OTHER_ID, label: "Pat Reviewer" })]);

      await expect(
        caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "You are not a required approver of this decision" });
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });

    it("approving twice changes nothing the second time", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ state: "APPROVED" })]);

      const result = await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "APPROVE",
      });

      expect(result.accepted).toBe(false);
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
      expect(db.decision.updateMany).not.toHaveBeenCalled();
    });

    it("takes the decision's row lock before any approval write, so two last approvals cannot both miss", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);

      await caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" });

      // SELECT ... FROM "Decision" WHERE id = <id> FOR UPDATE, first in the transaction.
      const [strings, id] = db.$queryRaw.mock.calls[0]! as unknown as [TemplateStringsArray, string];
      expect(strings.join("?")).toMatch(/FROM "Decision" WHERE "id" = \? FOR UPDATE/);
      expect(id).toBe(DECISION_ID);
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        db.decisionApprover.updateMany.mock.invocationCallOrder[0]!,
      );
      // The un-approved count is read after the lock, so it sees the other
      // approver's committed answer.
      expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        db.decisionApprover.count.mock.invocationCallOrder[0]!,
      );
    });

    it("an answer that lost the race to the other approver's acceptance is a conflict", async () => {
      withWorkspaceRole(db, "member");
      const row = withDecision(db, [approver()]);
      // By the time this transaction holds the lock, the decision is accepted.
      db.$queryRaw.mockImplementation((() => {
        row.status = "ACCEPTED";
        return Promise.resolve([]);
      }) as never);

      await expect(
        caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });

    it("an answer is tied to the response window it was read in: a statement edit in between makes it miss", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);
      // The reset restarted the window, so the compare-and-set matches nothing.
      db.decisionApprover.updateMany.mockResolvedValue({ count: 0 } as never);

      await expect(
        caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" }),
      ).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/changed while you were answering/) as string });
      const { where } = db.decisionApprover.updateMany.mock.calls[0]![0] as { where: Record<string, unknown> };
      expect(where).toHaveProperty("requestedAt", new Date("2026-12-01T09:00:00.000Z"));
      expect(db.decisionDecider.create).not.toHaveBeenCalled();
      expect(db.decision.updateMany).not.toHaveBeenCalled();
    });

    it("a row that changed while the approver was answering is a conflict, not an overwrite", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);
      db.decisionApprover.updateMany.mockResolvedValue({ count: 0 } as never);

      await expect(
        caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(db.decision.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      [{ status: "OPEN" }, /only while it is proposed/],
      [{ status: "ACCEPTED" }, /only while it is proposed/],
      [{ reviewState: "DRAFT" }, /still a draft/],
    ])("refuses while approvals are not open (%o)", async (overrides, message) => {
      // A draft is visible only to people who can edit it.
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()], overrides);

      await expect(
        caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(message) as string });
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });

    it.each(["agent-key", "agent-context", "whatsapp-gateway", "telegram-gateway", "matrix-gateway", "voice-session"])(
      "refuses a %s credential, even with the named approver as session user",
      async (tokenType) => {
        withWorkspaceRole(db, "member");
        withDecision(db, [approver()]);

        await expect(
          caller(db, tokenType).decision.respondToApproval({
            workspaceId: WORKSPACE_ID,
            decisionId: DECISION_ID,
            response: "APPROVE",
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringMatching(/only a person/i) as string });
        expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
        expect(db.decision.updateMany).not.toHaveBeenCalled();
      },
    );

    it("refuses an agent's shadow user presenting a person's token type", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);
      db.user.findUnique.mockResolvedValue({ ...PERSON, isAgent: true } as never);
      db.externalAgent.findUnique.mockResolvedValue({ id: "agent-1", ownerId: "owner-1" } as never);

      await expect(
        caller(db, "api-token").decision.respondToApproval({
          workspaceId: WORKSPACE_ID,
          decisionId: DECISION_ID,
          response: "APPROVE",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("Position approvers", () => {
    it("names a Position, and a member and a Position together", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      db.user.findMany.mockResolvedValue([
        { id: OTHER_ID, name: "Pat Reviewer", email: "pat@example.test", isAgent: false },
      ] as never);
      db.position.findMany.mockResolvedValue([{ id: POSITION_ID, title: "Project Lead" }] as never);

      const result = await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ userId: OTHER_ID }, { positionId: POSITION_ID }],
      });

      expect(result).toEqual({ added: 2, removed: 0 });
      // The Position is looked up inside the workspace, never by id alone.
      expect(db.position.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: [POSITION_ID] }, workspaceId: WORKSPACE_ID } }),
      );
      const { data } = db.decisionApprover.createMany.mock.calls[0]![0] as { data: Array<Record<string, unknown>> };
      expect(data).toEqual([
        expect.objectContaining({ userId: OTHER_ID, positionId: null, label: "Pat Reviewer" }),
        expect.objectContaining({ userId: null, positionId: POSITION_ID, label: "Project Lead" }),
      ]);
    });

    it("refuses a Position from another workspace", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      db.position.findMany.mockResolvedValue([] as never);

      await expect(
        caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, add: [{ positionId: "pos-x" }] }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Position not found in this workspace" });
      expect(db.decisionApprover.createMany).not.toHaveBeenCalled();
    });

    it("refuses a Position when none of the people who hold it can see the decision", async () => {
      withDecision(db, []);
      // The caller is a member; the Position's only holder has no way to the decision.
      db.workspaceUser.findUnique.mockImplementation(((args: {
        where: { userId_workspaceId: { userId: string } };
      }) =>
        Promise.resolve(
          args.where.userId_workspaceId.userId === USER_ID
            ? { userId: USER_ID, workspaceId: WORKSPACE_ID, role: "member" }
            : null,
        )) as never);
      db.workspace.findUnique.mockResolvedValue({ id: WORKSPACE_ID, ownerId: "someone-else" } as never);
      db.position.findMany.mockResolvedValue([
        {
          id: POSITION_ID,
          title: "Project Lead",
          holders: [{ workspaceUser: { userId: "holder-1", user: { isAgent: false } } }],
        },
      ] as never);

      await expect(
        caller(db).decision.setApprovers({
          workspaceId: WORKSPACE_ID,
          decisionId: DECISION_ID,
          add: [{ positionId: POSITION_ID }],
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Nobody who holds Project Lead can see this decision, so it cannot be approved",
      });
      expect(db.decisionApprover.createMany).not.toHaveBeenCalled();
    });

    it("names a Position when one of the people who hold it can see the decision", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      db.position.findMany.mockResolvedValue([
        {
          id: POSITION_ID,
          title: "Project Lead",
          holders: [
            { workspaceUser: { userId: "agent-holder", user: { isAgent: true } } },
            { workspaceUser: { userId: OTHER_ID, user: { isAgent: false } } },
          ],
        },
      ] as never);

      const result = await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ positionId: POSITION_ID }],
      });

      expect(result).toEqual({ added: 1, removed: 0 });
    });

    it("a person who holds the Position approves for it", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [positionApprover([{ userId: "agent-user", isAgent: true }, { userId: USER_ID }])]);

      const result = await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "APPROVE",
      });

      expect(result.accepted).toBe(true);
      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { id: "appr-pos", state: "PENDING", requestedAt: new Date("2026-12-01T09:00:00.000Z") },
        data: expect.objectContaining({ state: "APPROVED", respondedById: USER_ID }) as unknown,
      });
    });

    it("one answer covers every row that is the person's: their own name and the Position they hold", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver(), positionApprover([{ userId: USER_ID }])]);

      await caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" });

      expect(db.decisionApprover.updateMany).toHaveBeenCalledTimes(2);
    });

    it("someone who does not hold the Position cannot approve for it", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [positionApprover([{ userId: OTHER_ID }])]);

      await expect(
        caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "You are not a required approver of this decision" });
    });

    it("a holder who is an agent never counts, even when the caller reaches the service as a person", async () => {
      // The router refuses an agent's credential before this. The service
      // holds the rule too: a holder flagged as an agent is not an approver.
      withDecision(db, [positionApprover([{ userId: USER_ID, isAgent: true }])]);

      await expect(
        respondToApproval(db as unknown as PrismaClient, {
          decisionId: DECISION_ID,
          workspaceId: WORKSPACE_ID,
          userId: USER_ID,
          principal: { kind: "human", userId: USER_ID, surface: "web" },
          response: "APPROVE",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "You are not a required approver of this decision" });
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });

    it("the service refuses an agent principal whatever the rows say", async () => {
      withDecision(db, [approver()]);

      await expect(
        respondToApproval(db as unknown as PrismaClient, {
          decisionId: DECISION_ID,
          workspaceId: WORKSPACE_ID,
          userId: USER_ID,
          principal: { kind: "agent_for_human", userId: USER_ID, surface: "agent-context" },
          response: "APPROVE",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringMatching(/only a person can approve/i) as string });
      expect(db.decision.findFirst).not.toHaveBeenCalled();
    });
  });

  describe("blocked rows", () => {
    it("a Position with no person as holder is blocked: listed apart, and it still gates acceptance", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [positionApprover([{ userId: "agent-user", isAgent: true }])]);

      const result = await caller(db).decision.get({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });
      expect(result.waitingOn).toEqual([]);
      expect(result.blocked).toEqual(["Project Lead"]);
      expect(result.canRespond).toBe(false);
      expect(result.approvers[0]).toMatchObject({
        kind: "position",
        blockedReason: "Project Lead has no person as holder",
      });

      await expect(
        caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "ACCEPTED" }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Waiting on Project Lead. Project Lead has no person as holder",
      });
    });

    it("a member who has left the workspace is blocked, and cannot approve", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ userId: OTHER_ID, label: "Pat Reviewer" })]);
      withMembers(db, [USER_ID]);

      const result = await caller(db).decision.get({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });
      expect(result.blocked).toEqual(["Pat Reviewer"]);
      expect(result.approvers[0]).toMatchObject({
        kind: "user",
        blockedReason: "Pat Reviewer is no longer a member of this workspace",
      });
    });

    it("a row whose user or Position was deleted is blocked", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ userId: null, positionId: null, label: "Old Lead" })]);

      const result = await caller(db).decision.get({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });
      expect(result.blocked).toEqual(["Old Lead"]);
      expect(result.approvers[0]).toMatchObject({ kind: "removed", blockedReason: "Old Lead is no longer in this workspace" });
    });

    it("a blocked row is cleared by removing it; the decision can then be accepted by hand", async () => {
      withWorkspaceRole(db, "admin");
      withDecision(db, [positionApprover([])]);

      const result = await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        remove: ["appr-pos"],
      });
      expect(result).toEqual({ added: 0, removed: 1 });
      // Removing is not agreeing: nothing accepts the decision.
      expect(db.decision.update).not.toHaveBeenCalled();
      expect(db.decision.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("an approver must be able to see the decision", () => {
    it("refuses a member who cannot view a decision in a restricted project", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [], { projectId: "proj-1" });
      // A restricted project the caller created: the caller can edit it, a
      // plain workspace member who is not on the project cannot see it.
      db.project.findUnique.mockResolvedValue({
        createdById: USER_ID,
        teamId: null,
        workspaceId: WORKSPACE_ID,
        isPublic: false,
        isRestricted: true,
      } as never);
      db.projectMember.findFirst.mockResolvedValue(null);
      db.user.findMany.mockResolvedValue([
        { id: OTHER_ID, name: "Pat Reviewer", email: "pat@example.test", isAgent: false },
      ] as never);

      await expect(
        caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, add: [{ userId: OTHER_ID }] }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Pat Reviewer cannot see this decision, so they cannot approve it",
      });
      expect(db.decisionApprover.createMany).not.toHaveBeenCalled();
    });

    it("a draft's approver is checked as they will meet it, once it is confirmed", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [], { reviewState: "DRAFT", source: "AGENT" });
      // The other member is a workspace viewer: a draft is hidden from them,
      // a confirmed decision is not.
      db.workspaceUser.findUnique.mockImplementation(((args: {
        where: { userId_workspaceId: { userId: string } };
      }) =>
        Promise.resolve({
          userId: args.where.userId_workspaceId.userId,
          workspaceId: WORKSPACE_ID,
          role: args.where.userId_workspaceId.userId === USER_ID ? "member" : "viewer",
        })) as never);
      db.user.findMany.mockResolvedValue([
        { id: OTHER_ID, name: "Pat Reviewer", email: "pat@example.test", isAgent: false },
      ] as never);

      const result = await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ userId: OTHER_ID }],
      });

      expect(result).toEqual({ added: 1, removed: 0 });
      const { data } = db.decisionApprover.createMany.mock.calls[0]![0] as { data: Array<Record<string, unknown>> };
      // A draft's approvers are not asked yet.
      expect(data[0]).toMatchObject({ userId: OTHER_ID, requestedAt: null });
    });
  });

  describe("declining, and changing an answer", () => {
    it.each([undefined, null, "", "   "])("declining without a comment (%o) is refused", async (comment) => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);

      await expect(
        caller(db).decision.respondToApproval({
          workspaceId: WORKSPACE_ID,
          decisionId: DECISION_ID,
          response: "DECLINE",
          comment,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/why you are declining/) as string });
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });

    it("declining with a comment records it, keeps the decision proposed and unseats the decider", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);

      const result = await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "DECLINE",
        comment: "  The classifier has no human review step.  ",
      });

      expect(result).toEqual({ decisionId: DECISION_ID, state: "DECLINED", accepted: false });
      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { id: "appr-1", state: "PENDING", requestedAt: new Date("2026-12-01T09:00:00.000Z") },
        data: {
          state: "DECLINED",
          respondedById: USER_ID,
          respondedAt: expect.any(Date) as Date,
          comment: "The classifier has no human review step.",
        },
      });
      expect(db.decisionDecider.deleteMany).toHaveBeenCalledWith({ where: { decisionId: DECISION_ID, userId: USER_ID } });
      expect(db.decisionDecider.create).not.toHaveBeenCalled();
      // Status is untouched: no write to the decision, no accepted event, no post.
      expect(db.decision.updateMany).not.toHaveBeenCalled();
      expect(db.decision.update).not.toHaveBeenCalled();
      expect(emitOutboundPost).not.toHaveBeenCalled();
    });

    it("decline then approve: the changed answer accepts the decision", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ state: "DECLINED", comment: "Not yet" })]);

      const result = await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "APPROVE",
      });

      expect(result).toEqual({ decisionId: DECISION_ID, state: "APPROVED", accepted: true });
      // Moved from the declined state that was read, and the old reason is cleared.
      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { id: "appr-1", state: "DECLINED", requestedAt: new Date("2026-12-01T09:00:00.000Z") },
        data: expect.objectContaining({ state: "APPROVED", comment: null }) as unknown,
      });
      expect(db.decision.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "ACCEPTED" }) as unknown }),
      );
    });

    it("approve then decline, while the decision is still proposed", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [
        approver({ state: "APPROVED" }),
        approver({ id: "appr-2", userId: OTHER_ID, label: "Pat Reviewer" }),
      ]);

      const result = await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "DECLINE",
        comment: "I read the appendix. No.",
      });

      expect(result.state).toBe("DECLINED");
      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "appr-1", state: "APPROVED", requestedAt: new Date("2026-12-01T09:00:00.000Z") } }),
      );
    });

    it("an answer cannot be changed once the decision is accepted", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ state: "APPROVED" })], { status: "ACCEPTED" });

      await expect(
        caller(db).decision.respondToApproval({
          workspaceId: WORKSPACE_ID,
          decisionId: DECISION_ID,
          response: "DECLINE",
          comment: "Second thoughts",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });

    it("get returns the decline comment for the panel", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ state: "DECLINED", comment: "Not yet" })]);

      const result = await caller(db).decision.get({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });
      expect(result.approvers[0]).toMatchObject({ state: "DECLINED", comment: "Not yet" });
      expect(result.waitingOn).toEqual(["James"]);
    });
  });

  describe("editing the approver list", () => {
    const PAT = { id: OTHER_ID, name: "Pat Reviewer", email: "pat@example.test", isAgent: false };
    const PAT_ROW = approver({ userId: OTHER_ID, label: "Pat Reviewer" });
    const activityActions = () =>
      db.workspaceActivityEvent.create.mock.calls.map(
        (call) => (call[0] as { data: { action: string; metadata: Record<string, unknown> } }).data,
      );

    it.each(["ACCEPTED", "SUPERSEDED", "DEPRECATED"])(
      "a %s decision's approvers are part of the record: no adding, no removing",
      async (status) => {
        withWorkspaceRole(db, "member");
        withDecision(db, [PAT_ROW], { status });

        for (const change of [{ add: [{ userId: USER_ID }] }, { remove: ["appr-1"] }]) {
          await expect(
            caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, ...change }),
          ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/already decided/) as string });
        }
        expect(db.decisionApprover.createMany).not.toHaveBeenCalled();
        expect(db.decisionApprover.deleteMany).not.toHaveBeenCalled();
      },
    );

    it.each(["agent-context", "matrix-gateway", "voice-session"])(
      "an agent (%s) may name an approver on a confirmed decision",
      async (tokenType) => {
        withWorkspaceRole(db, "member");
        withDecision(db, []);
        db.user.findMany.mockResolvedValue([PAT] as never);

        const result = await caller(db, tokenType).decision.setApprovers({
          workspaceId: WORKSPACE_ID,
          decisionId: DECISION_ID,
          add: [{ userId: OTHER_ID }],
        });
        expect(result).toEqual({ added: 1, removed: 0 });
      },
    );

    it.each(["agent-key", "agent-context", "whatsapp-gateway", "telegram-gateway", "matrix-gateway", "voice-session"])(
      "an agent (%s) may not remove an approver from a confirmed decision",
      async (tokenType) => {
        withWorkspaceRole(db, "member");
        withDecision(db, [PAT_ROW]);
        db.externalAgent.findUnique.mockResolvedValue({ id: "agent-1", ownerId: "owner-1" } as never);

        await expect(
          caller(db, tokenType).decision.setApprovers({
            workspaceId: WORKSPACE_ID,
            decisionId: DECISION_ID,
            remove: ["appr-1"],
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringMatching(/only a person can remove/i) as string });
        expect(db.decisionApprover.deleteMany).not.toHaveBeenCalled();
      },
    );

    it("an agent may remove an approver from a draft, which nobody has confirmed yet", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [PAT_ROW], { reviewState: "DRAFT", source: "AGENT" });

      const result = await caller(db, "agent-context").decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        remove: ["appr-1"],
      });
      expect(result).toEqual({ added: 0, removed: 1 });
    });

    it("an edit that lost the race to the last approval is refused: the decision is decided", async () => {
      withWorkspaceRole(db, "admin");
      const row = withDecision(db, [PAT_ROW]);
      db.$queryRaw.mockImplementation((() => {
        row.status = "ACCEPTED";
        return Promise.resolve([]);
      }) as never);

      await expect(
        caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, remove: ["appr-1"] }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(db.decisionApprover.deleteMany).not.toHaveBeenCalled();
    });

    it("OD-1: a member with edit access cannot remove an approver", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [PAT_ROW]);

      await expect(
        caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, remove: ["appr-1"] }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(db.decisionApprover.deleteMany).not.toHaveBeenCalled();
    });

    it("OD-1: a workspace admin removes an approver, and it is logged", async () => {
      withWorkspaceRole(db, "admin");
      withDecision(db, [PAT_ROW]);

      const result = await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        remove: ["appr-1"],
      });

      expect(result).toEqual({ added: 0, removed: 1 });
      expect(activityActions()).toEqual([
        expect.objectContaining({
          action: "approver_removed",
          metadata: expect.objectContaining({ label: "D-0007", approvers: ["Pat Reviewer"] }) as unknown,
        }),
      ]);
    });

    it("removing the last approver who had not approved does not accept the decision", async () => {
      withWorkspaceRole(db, "admin");
      withDecision(db, [approver({ state: "APPROVED" }), approver({ id: "appr-2", userId: OTHER_ID, label: "Pat Reviewer" })]);

      await caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, remove: ["appr-2"] });

      expect(db.decision.update).not.toHaveBeenCalled();
      expect(db.decision.updateMany).not.toHaveBeenCalled();
      expect(activityActions().map((event) => event.action)).toEqual(["approver_removed"]);
    });

    it("naming an approver is logged with who was named", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      db.user.findMany.mockResolvedValue([PAT] as never);

      await caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, add: [{ userId: OTHER_ID }] });

      expect(activityActions()).toEqual([
        expect.objectContaining({
          action: "approver_added",
          metadata: expect.objectContaining({ approvers: ["Pat Reviewer"] }) as unknown,
        }),
      ]);
    });

    it("nothing is logged for a draft: the feed has no per-decision access check", async () => {
      withWorkspaceRole(db, "admin");
      withDecision(db, [PAT_ROW], { reviewState: "DRAFT", source: "AGENT" });
      db.user.findMany.mockResolvedValue([{ ...PAT, id: "user-3", name: "Cy" }] as never);
      withMembers(db, [USER_ID, OTHER_ID, "user-3"]);

      await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ userId: "user-3" }],
        remove: ["appr-1"],
      });

      expect(db.workspaceActivityEvent.create).not.toHaveBeenCalled();
    });

    it("approving and declining are each logged", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver(), approver({ id: "appr-2", userId: OTHER_ID, label: "Pat Reviewer" })]);
      db.decisionApprover.count.mockResolvedValue(1 as never);

      await caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" });
      await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "DECLINE",
        comment: "On reflection, no",
      });

      expect(activityActions().map((event) => [event.action, event.metadata.approvers])).toEqual([
        ["approved", ["James"]],
        ["declined", ["James"]],
      ]);
    });
  });

  describe("approvers when logging a decision", () => {
    const PAT = { id: OTHER_ID, name: "Pat Reviewer", email: "pat@example.test", isAgent: false };

    /** A create that goes through: counter, creator lookup and the insert. */
    function withCreate() {
      db.workspace.update.mockResolvedValue({ decisionCounter: 8 } as never);
      db.user.findMany.mockResolvedValue([PAT] as never);
      db.position.findMany.mockResolvedValue([{ id: POSITION_ID, title: "Project Lead" }] as never);
      db.decision.create.mockImplementation(((args: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: "dec-new", ...args.data })) as never);
    }
    const createData = () => (db.decision.create.mock.calls[0]![0] as { data: Record<string, unknown> }).data;

    it("a person logs a proposed decision naming a member and a Position: both are asked at once", async () => {
      withWorkspaceRole(db, "member");
      withCreate();

      const result = await caller(db).decision.create({
        workspaceId: WORKSPACE_ID,
        statement: "The classifier may raise an Alert",
        status: "PROPOSED",
        approvers: [{ userId: OTHER_ID }, { positionId: POSITION_ID }],
      });

      expect(result.label).toBe("D-0008");
      expect(createData()).toMatchObject({
        status: "PROPOSED",
        reviewState: "CONFIRMED",
        approvers: {
          create: [
            { userId: OTHER_ID, positionId: null, label: "Pat Reviewer", requestedAt: expect.any(Date) as Date, addedById: USER_ID },
            { userId: null, positionId: POSITION_ID, label: "Project Lead", requestedAt: expect.any(Date) as Date, addedById: USER_ID },
          ],
        },
      });
    });

    it("refuses a decision that would start accepted with approvers", async () => {
      withWorkspaceRole(db, "member");
      withCreate();

      await expect(
        caller(db).decision.create({
          workspaceId: WORKSPACE_ID,
          statement: "The classifier may raise an Alert",
          status: "ACCEPTED",
          approvers: [{ userId: OTHER_ID }],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/starts as proposed/) as string });
      expect(db.decision.create).not.toHaveBeenCalled();
    });

    it("an open question can name approvers; they are asked once it is proposed", async () => {
      withWorkspaceRole(db, "member");
      withCreate();

      await caller(db).decision.create({
        workspaceId: WORKSPACE_ID,
        statement: "May the classifier raise an Alert?",
        status: "OPEN",
        approvers: [{ userId: OTHER_ID }],
      });

      expect(createData().approvers).toEqual({
        create: [expect.objectContaining({ userId: OTHER_ID, requestedAt: null })],
      });
    });

    it("an agent's draft carries its approvers, and nobody is asked until a person confirms it", async () => {
      withWorkspaceRole(db, "member");
      withCreate();

      await caller(db, "agent-context").decision.create({
        workspaceId: WORKSPACE_ID,
        statement: "The classifier may raise an Alert",
        approvers: [{ userId: OTHER_ID }],
      });

      expect(createData()).toMatchObject({
        reviewState: "DRAFT",
        approvers: { create: [expect.objectContaining({ userId: OTHER_ID, requestedAt: null })] },
      });
      expect(db.workspaceActivityEvent.create).not.toHaveBeenCalled();
    });

    it("refuses an approver who is not in the workspace, before anything is created", async () => {
      withWorkspaceRole(db, "member");
      withCreate();
      withMembers(db, [USER_ID]);

      await expect(
        caller(db).decision.create({
          workspaceId: WORKSPACE_ID,
          statement: "x",
          status: "PROPOSED",
          approvers: [{ userId: OTHER_ID }],
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(db.decision.create).not.toHaveBeenCalled();
      expect(db.workspace.update).not.toHaveBeenCalled();
    });

    it("regression: a create with no approvers writes no approver rows and looks nobody up", async () => {
      withWorkspaceRole(db, "member");
      withCreate();

      await caller(db).decision.create({ workspaceId: WORKSPACE_ID, statement: "Use tRPC", status: "ACCEPTED" });

      expect(createData()).not.toHaveProperty("approvers");
      expect(createData()).toMatchObject({ status: "ACCEPTED", reviewState: "CONFIRMED" });
      expect(db.user.findMany).not.toHaveBeenCalled();
      expect(db.position.findMany).not.toHaveBeenCalled();
    });
  });

  describe("clearing approvals", () => {
    const RESET = {
      state: "PENDING",
      respondedById: null,
      respondedAt: null,
      comment: null,
      remindedAt: null,
    };
    const APPROVED_ROWS = [
      approver({ state: "APPROVED" }),
      approver({ id: "appr-2", userId: OTHER_ID, label: "Pat Reviewer", state: "DECLINED", comment: "No" }),
    ];

    /** The decision's own writes land on the row, so later reads see the new state. */
    function withWritableDecision(approvers: Array<ReturnType<typeof approver>>, overrides: Record<string, unknown> = {}) {
      const row = withDecision(db, approvers, overrides);
      db.decisionApprover.findFirst.mockImplementation((() =>
        Promise.resolve(approvers.length > 0 ? { decision: { statement: row.statement } } : null)) as never);
      db.decisionApprover.count.mockResolvedValue(approvers.length as never);
      db.decision.update.mockImplementation(((args: { data: Record<string, unknown> }) => {
        Object.assign(row, args.data);
        return Promise.resolve({ ...row, supersededBy: null });
      }) as never);
      return row;
    }

    it("a statement edit clears every answer and restarts the response window", async () => {
      withWorkspaceRole(db, "member");
      withWritableDecision(APPROVED_ROWS);

      const result = await caller(db).decision.update({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        statement: "A person reviews every Alert the classifier raises",
      });

      expect(result.statement).toBe("A person reviews every Alert the classifier raises");
      // The edit and the reset share one transaction.
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { decisionId: DECISION_ID },
        data: { ...RESET, requestedAt: expect.any(Date) as Date },
      });
    });

    it("a statement that only differs by surrounding whitespace clears nothing", async () => {
      withWorkspaceRole(db, "member");
      const row = withWritableDecision(APPROVED_ROWS);

      await caller(db).decision.update({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        statement: `  ${row.statement}  `,
      });

      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      [{ body: "## Context\nMore reasoning" }],
      [{ title: "Classifier raises Alerts" }],
      [{ decidedAt: new Date("2026-12-02T00:00:00.000Z") }],
    ])("an edit that leaves the statement alone (%o) keeps the answers", async (patch) => {
      withWorkspaceRole(db, "member");
      withWritableDecision(APPROVED_ROWS);

      await caller(db).decision.update({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, ...patch });

      expect(db.decision.update).toHaveBeenCalledTimes(1);
      expect(db.decisionApprover.findFirst).not.toHaveBeenCalled();
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });

    it("a statement edit on an open question clears the answers without starting a window", async () => {
      withWorkspaceRole(db, "member");
      withWritableDecision(APPROVED_ROWS, { status: "OPEN" });

      await caller(db).decision.update({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, statement: "Reworded" });

      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { decisionId: DECISION_ID },
        data: { ...RESET, requestedAt: null },
      });
    });

    it("a statement edit on a decision with no approvers is the single write it always was", async () => {
      withWorkspaceRole(db, "member");
      withWritableDecision([]);

      await caller(db).decision.update({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, statement: "Reworded" });

      expect(db.decision.update).toHaveBeenCalledTimes(1);
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
    });

    it("re-opening an accepted decision as proposed clears its approvals and asks again", async () => {
      withWorkspaceRole(db, "member");
      withWritableDecision([approver({ state: "APPROVED" })], { status: "ACCEPTED" });

      const result = await caller(db).decision.setStatus({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        status: "PROPOSED",
      });

      expect(result.status).toBe("PROPOSED");
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { decisionId: DECISION_ID },
        data: { ...RESET, requestedAt: expect.any(Date) as Date },
      });
    });

    it("a resolution draft that re-opens a decided decision clears its approvals too", async () => {
      withWorkspaceRole(db, "member");
      const target = withDecision(db, [approver({ state: "APPROVED" })], {
        id: "target-1",
        status: "ACCEPTED",
        body: null,
        evidence: [],
      });
      const draft = {
        ...target,
        id: "draft-1",
        number: 9,
        status: "PROPOSED",
        reviewState: "DRAFT",
        supersededById: "target-1",
        approvers: [],
      };
      db.decision.findFirst
        .mockReset()
        .mockResolvedValueOnce(draft as never) // router subject load
        .mockResolvedValueOnce(draft as never) // service transition load
        .mockResolvedValueOnce(target as never); // the target it resolves
      db.decisionTag.findMany.mockResolvedValue([] as never);
      db.decision.deleteMany.mockResolvedValue({ count: 1 } as never);
      db.decision.update.mockResolvedValue({ ...target, status: "PROPOSED", supersededBy: null } as never);

      await caller(db).decision.confirmDraft({ workspaceId: WORKSPACE_ID, decisionId: "draft-1", status: "PROPOSED" });

      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { decisionId: "target-1" },
          data: expect.objectContaining({ state: "PENDING", respondedById: null }) as unknown,
        }),
      );
    });

    it("re-opening it as a question clears the approvals; nobody is asked until it is proposed", async () => {
      withWorkspaceRole(db, "member");
      withWritableDecision([approver({ state: "APPROVED" })], { status: "ACCEPTED" });

      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "OPEN" });

      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { decisionId: DECISION_ID },
        data: { ...RESET, requestedAt: null },
      });
    });

    it("re-proposing a deprecated decision clears its approvals too", async () => {
      withWorkspaceRole(db, "member");
      withWritableDecision([approver({ state: "APPROVED" })], { status: "DEPRECATED" });

      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "PROPOSED" });

      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: "PENDING" }) as unknown }),
      );
    });

    it("moving between proposed and open, or deprecating, clears nothing", async () => {
      withWorkspaceRole(db, "member");
      withWritableDecision(APPROVED_ROWS);

      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "OPEN" });
      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "PROPOSED" });
      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "DEPRECATED" });

      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("re-opening a decision with no approvers is the single write it always was", async () => {
      withWorkspaceRole(db, "member");
      withWritableDecision([], { status: "ACCEPTED" });

      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "PROPOSED" });

      expect(db.decision.update).toHaveBeenCalledTimes(1);
      expect(db.$transaction).not.toHaveBeenCalled();
    });
  });

  describe("the gate: no accept path gets past an approver who has not approved", () => {
    const PAT_PENDING = approver({ userId: OTHER_ID, label: "Pat Reviewer" });

    it("setStatus to ACCEPTED is refused, naming who the decision is waiting on", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ state: "APPROVED" }), PAT_PENDING]);

      await expect(
        caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "ACCEPTED" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Waiting on Pat Reviewer" });
      expect(db.decision.update).not.toHaveBeenCalled();
      expect(db.workspaceActivityEvent.create).not.toHaveBeenCalled();
      expect(emitOutboundPost).not.toHaveBeenCalled();
    });

    it("an approver named between the check and the write still gates acceptance", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      // No approver at the first check; one has been named by the time the
      // accept holds the decision's lock.
      let reads = 0;
      db.decisionApprover.findMany.mockImplementation((() => {
        reads += 1;
        return Promise.resolve(
          reads === 1
            ? []
            : [{ ...PAT_PENDING, decision: { workspaceId: WORKSPACE_ID, status: "PROPOSED", reviewState: "CONFIRMED" } }],
        );
      }) as never);

      await expect(
        caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "ACCEPTED" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Waiting on Pat Reviewer" });
      expect(db.$queryRaw).toHaveBeenCalled();
      expect(db.decision.update).not.toHaveBeenCalled();
    });

    it("a declined approver gates acceptance too, and an open question says to propose it first", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ state: "DECLINED" }), PAT_PENDING], { status: "OPEN" });

      await expect(
        caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "ACCEPTED" }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Waiting on James and Pat Reviewer. Mark it proposed so they can approve",
      });
      expect(db.decision.update).not.toHaveBeenCalled();
    });

    it("other status moves are not gated: a decision waiting on an approver can still be deprecated", async () => {
      withWorkspaceRole(db, "member");
      const row = withDecision(db, [PAT_PENDING]);
      db.decision.update.mockResolvedValue({ ...row, status: "DEPRECATED", supersededBy: null } as never);

      const result = await caller(db).decision.setStatus({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        status: "DEPRECATED",
      });
      expect(result.status).toBe("DEPRECATED");
    });

    it("confirming a draft as accepted is refused", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [PAT_PENDING], { reviewState: "DRAFT", source: "AGENT", body: null, evidence: [] });

      await expect(
        caller(db).decision.confirmDraft({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "ACCEPTED" }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Waiting on Pat Reviewer. Confirm it as proposed so they can approve",
      });
      // Still a draft: nothing was published.
      expect(db.decision.updateMany).not.toHaveBeenCalled();
      expect(db.workspaceActivityEvent.create).not.toHaveBeenCalled();
    });

    it("a draft with approvers can still be confirmed as proposed", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [PAT_PENDING], { reviewState: "DRAFT", source: "AGENT", body: null, evidence: [] });

      await caller(db).decision.confirmDraft({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });

      expect(db.decision.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ reviewState: "CONFIRMED" }) as unknown }),
      );
    });

    it("a resolution draft that would accept its target is refused, and the draft is left in place", async () => {
      withWorkspaceRole(db, "member");
      const target = withDecision(db, [PAT_PENDING], { id: "target-1", status: "OPEN", body: null, evidence: [] });
      const draft = {
        ...target,
        id: "draft-1",
        number: 9,
        status: "ACCEPTED",
        reviewState: "DRAFT",
        supersededById: "target-1",
        approvers: [],
      };
      db.decision.findFirst
        .mockReset()
        .mockResolvedValueOnce(draft as never) // router subject load
        .mockResolvedValueOnce(draft as never) // service transition load
        .mockResolvedValueOnce(target as never); // the target it resolves

      await expect(
        caller(db).decision.confirmDraft({ workspaceId: WORKSPACE_ID, decisionId: "draft-1" }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Waiting on Pat Reviewer. Mark it proposed so they can approve",
      });
      expect(db.decision.deleteMany).not.toHaveBeenCalled();
      expect(db.decision.update).not.toHaveBeenCalled();
    });

    it("once every approver has approved, a person can accept by hand", async () => {
      withWorkspaceRole(db, "member");
      const row = withDecision(db, [approver({ state: "APPROVED" })]);
      db.decision.update.mockResolvedValue({ ...row, status: "ACCEPTED", supersededBy: null } as never);

      const result = await caller(db).decision.setStatus({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        status: "ACCEPTED",
      });
      expect(result.status).toBe("ACCEPTED");
    });

    it("regression: a decision with no approvers accepts exactly as before", async () => {
      withWorkspaceRole(db, "member");
      const row = withDecision(db, []);
      db.decision.update.mockResolvedValue({ ...row, status: "ACCEPTED", supersededBy: null } as never);

      const result = await caller(db).decision.setStatus({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        status: "ACCEPTED",
      });

      expect(result.status).toBe("ACCEPTED");
      // The same single write as before approvers existed: status, date, decider claim.
      expect(db.decision.update).toHaveBeenCalledTimes(1);
      const { data } = db.decision.update.mock.calls[0]![0] as { data: Record<string, unknown> };
      expect(data).toMatchObject({ status: "ACCEPTED", supersededById: null, decidedAt: expect.any(Date) as Date });
      expect(data).toHaveProperty("deciders");
      // No approver is resolved, written or asked.
      expect(db.workspaceUser.findMany).not.toHaveBeenCalled();
      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
      expect(db.workspaceActivityEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ action: "accepted" }) as unknown }),
      );
      expect(emitOutboundPost).toHaveBeenCalledTimes(1);
    });
  });

  describe("notifications", () => {
    const PAT = { id: OTHER_ID, name: "Pat Reviewer", email: "pat@example.test", isAgent: false };
    const WINDOW = new Date("2026-12-01T09:00:00.000Z");
    const PAT_ROW = approver({ userId: OTHER_ID, label: "Pat Reviewer", requestedAt: WINDOW });

    it("naming an approver on a proposed decision asks them at once", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      db.user.findMany.mockResolvedValue([PAT] as never);
      // The row as it reads back once it has been created.
      db.decisionApprover.findMany.mockResolvedValue([PAT_ROW] as never);

      await caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, add: [{ userId: OTHER_ID }] });

      expect(await emittedApprovals()).toEqual([
        {
          actorUserId: USER_ID,
          decisionId: DECISION_ID,
          kind: "requested",
          approverId: "appr-1",
          approverLabel: "Pat Reviewer",
          recipientUserIds: [OTHER_ID],
          eventKey: String(WINDOW.getTime()),
        },
      ]);
      // Only the rows just added are asked, and only rows with a window.
      const { where } = db.decisionApprover.findMany.mock.calls.at(-1)![0] as { where: Record<string, unknown> };
      expect(where).toMatchObject({
        decisionId: DECISION_ID,
        state: "PENDING",
        requestedAt: { not: null },
        OR: [{ userId: { in: [OTHER_ID] } }, { positionId: { in: [] } }],
      });
    });

    it("naming an approver on an open question asks nobody yet", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [], { status: "OPEN" });
      db.user.findMany.mockResolvedValue([PAT] as never);

      await caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, add: [{ userId: OTHER_ID }] });

      expect(await emittedApprovals()).toEqual([]);
    });

    it("a Position row asks every person who holds it, and never an agent holder", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);
      db.position.findMany.mockResolvedValue([{ id: POSITION_ID, title: "Project Lead" }] as never);
      db.decisionApprover.findMany.mockResolvedValue([
        positionApprover([{ userId: OTHER_ID }, { userId: "agent-user", isAgent: true }, { userId: "user-3" }]),
      ] as never);

      await caller(db).decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ positionId: POSITION_ID }],
      });

      expect(await emittedApprovals()).toEqual([
        expect.objectContaining({ kind: "requested", approverLabel: "Project Lead", recipientUserIds: [OTHER_ID, "user-3"] }),
      ]);
    });

    it("a person logging a proposed decision with approvers asks them", async () => {
      withWorkspaceRole(db, "member");
      db.workspace.update.mockResolvedValue({ decisionCounter: 8 } as never);
      db.user.findMany.mockResolvedValue([PAT] as never);
      db.decision.create.mockImplementation(((args: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: "dec-new", ...args.data })) as never);
      db.decisionApprover.findMany.mockResolvedValue([{ ...PAT_ROW, decisionId: "dec-new" }] as never);

      await caller(db).decision.create({
        workspaceId: WORKSPACE_ID,
        statement: "The classifier may raise an Alert",
        status: "PROPOSED",
        approvers: [{ userId: OTHER_ID }],
      });

      expect(await emittedApprovals()).toEqual([
        expect.objectContaining({ decisionId: "dec-new", kind: "requested", recipientUserIds: [OTHER_ID] }),
      ]);
    });

    it("a draft with approvers stays silent until a person confirms it as proposed", async () => {
      withWorkspaceRole(db, "member");
      // Naming an approver on an agent's draft: nobody is asked, nothing is logged.
      withDecision(db, [], { reviewState: "DRAFT", source: "AGENT", body: null, evidence: [] });
      db.user.findMany.mockResolvedValue([PAT] as never);
      await caller(db, "agent-context").decision.setApprovers({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        add: [{ userId: OTHER_ID }],
      });
      expect(await emittedApprovals()).toEqual([]);
      expect(db.workspaceActivityEvent.create).not.toHaveBeenCalled();

      // A person confirms it. It is proposed, so approvals open: the window
      // starts on every pending row and the approver is asked.
      const draftRow = approver({ userId: OTHER_ID, label: "Pat Reviewer", requestedAt: null });
      const row = withDecision(db, [draftRow], { reviewState: "DRAFT", source: "AGENT", body: null, evidence: [] });
      db.decision.updateMany.mockImplementation((() => {
        row.reviewState = "CONFIRMED";
        return Promise.resolve({ count: 1 });
      }) as never);
      db.decisionApprover.updateMany.mockImplementation(((args: { data: { requestedAt?: Date } }) => {
        if (args.data.requestedAt) draftRow.requestedAt = args.data.requestedAt;
        return Promise.resolve({ count: 1 });
      }) as never);

      await caller(db).decision.confirmDraft({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });

      expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
        where: { decisionId: DECISION_ID, state: "PENDING" },
        data: { requestedAt: expect.any(Date) as Date, remindedAt: null },
      });
      expect(await emittedApprovals()).toEqual([
        expect.objectContaining({
          actorUserId: USER_ID,
          kind: "requested",
          recipientUserIds: [OTHER_ID],
          eventKey: String(draftRow.requestedAt?.getTime()),
        }),
      ]);
    });

    it("marking an open question proposed opens its approvals: the window starts and the approver is asked", async () => {
      withWorkspaceRole(db, "member");
      const row = withDecision(db, [approver({ userId: OTHER_ID, label: "Pat Reviewer", requestedAt: null })], {
        status: "OPEN",
      });
      db.decision.update.mockImplementation(((args: { data: Record<string, unknown> }) => {
        Object.assign(row, args.data);
        return Promise.resolve({ ...row, supersededBy: null });
      }) as never);
      db.decisionApprover.updateMany.mockImplementation(((args: { data: { requestedAt?: Date } }) => {
        for (const a of row.approvers) a.requestedAt = args.data.requestedAt ?? a.requestedAt;
        return Promise.resolve({ count: 1 });
      }) as never);

      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "PROPOSED" });

      expect(await emittedApprovals()).toEqual([
        expect.objectContaining({ kind: "requested", approverLabel: "Pat Reviewer", recipientUserIds: [OTHER_ID] }),
      ]);
    });

    it("a status move on a decision with no approvers asks nobody and writes no approver row", async () => {
      withWorkspaceRole(db, "member");
      const row = withDecision(db, [], { status: "OPEN" });
      db.decision.update.mockResolvedValue({ ...row, status: "PROPOSED", supersededBy: null } as never);

      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "PROPOSED" });

      expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();
      expect(await emittedApprovals()).toEqual([]);
    });

    it.each([
      ["the owner", { ownerId: "owner-1" }, "owner-1"],
      ["with no owner, the person who logged it", { ownerId: null, createdById: "creator-1" }, "creator-1"],
      [
        "with no owner and an agent as author, whoever named the approver",
        { ownerId: null, createdById: "agent-user", createdBy: { isAgent: true } },
        "adder-1",
      ],
    ])("a decline tells %s, with the reason", async (_who, overrides, recipient) => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ addedById: "adder-1" })], overrides);
      // The adder is a person.
      db.user.findFirst.mockResolvedValue({ id: "adder-1" } as never);

      await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "DECLINE",
        comment: "No human review step",
      });

      expect(await emittedApprovals()).toEqual([
        expect.objectContaining({
          actorUserId: USER_ID,
          kind: "declined",
          approverId: "appr-1",
          recipientUserIds: [recipient],
          comment: "No human review step",
        }),
      ]);
    });

    it("a decline on a decision an agent logged and named the approver on tells the deciders", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ addedById: "agent-user" })], {
        ownerId: null,
        createdById: "agent-user",
        createdBy: { isAgent: true },
      });
      db.user.findFirst.mockResolvedValue(null);
      db.decisionDecider.findMany.mockResolvedValue([{ userId: "decider-1" }] as never);

      await caller(db).decision.respondToApproval({
        workspaceId: WORKSPACE_ID,
        decisionId: DECISION_ID,
        response: "DECLINE",
        comment: "No human review step",
      });

      expect(await emittedApprovals()).toEqual([
        expect.objectContaining({ kind: "declined", recipientUserIds: ["decider-1"] }),
      ]);
    });

    it("an approval tells nobody: the status change has its own activity entry and post", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver()]);

      await caller(db).decision.respondToApproval({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, response: "APPROVE" });

      expect(await emittedApprovals()).toEqual([]);
    });

    it("a statement change tells each approver whose answer it cleared, and not one who had not answered", async () => {
      withWorkspaceRole(db, "member");
      const row = withDecision(db, [
        approver({ state: "APPROVED" }),
        approver({ id: "appr-2", userId: OTHER_ID, label: "Pat Reviewer", state: "DECLINED", comment: "No" }),
        approver({ id: "appr-3", userId: "user-3", label: "Cy" }),
      ]);
      withMembers(db, [USER_ID, OTHER_ID, "user-3"]);
      db.decisionApprover.findFirst.mockResolvedValue({ decision: { statement: row.statement } } as never);
      db.decision.update.mockImplementation(((args: { data: Record<string, unknown> }) =>
        Promise.resolve({ ...row, ...args.data, supersededBy: null })) as never);

      await caller(db).decision.update({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, statement: "Reworded" });

      const emitted = await emittedApprovals();
      expect(emitted.map((e) => [e.kind, e.approverId, e.recipientUserIds])).toEqual([
        ["cleared", "appr-1", [USER_ID]],
        ["cleared", "appr-2", [OTHER_ID]],
      ]);
    });

    it("a removed approver is told who removed them", async () => {
      withWorkspaceRole(db, "admin");
      withDecision(db, [PAT_ROW]);

      await caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, remove: ["appr-1"] });

      expect(await emittedApprovals()).toEqual([
        expect.objectContaining({
          actorUserId: USER_ID,
          kind: "removed",
          approverId: "appr-1",
          approverLabel: "Pat Reviewer",
          recipientUserIds: [OTHER_ID],
        }),
      ]);
    });

    it("removing an approver from a draft tells nobody", async () => {
      withWorkspaceRole(db, "admin");
      withDecision(db, [PAT_ROW], { reviewState: "DRAFT", source: "AGENT" });

      await caller(db).decision.setApprovers({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, remove: ["appr-1"] });

      expect(await emittedApprovals()).toEqual([]);
    });

    it("re-opening an accepted decision as proposed asks its approvers again", async () => {
      withWorkspaceRole(db, "member");
      const row = withDecision(db, [approver({ userId: OTHER_ID, label: "Pat Reviewer", state: "APPROVED" })], {
        status: "ACCEPTED",
      });
      db.decisionApprover.count.mockResolvedValue(1 as never);
      db.decision.update.mockImplementation(((args: { data: Record<string, unknown> }) => {
        Object.assign(row, args.data);
        return Promise.resolve({ ...row, supersededBy: null });
      }) as never);
      db.decisionApprover.updateMany.mockImplementation(((args: { data: { state?: ApproverState; requestedAt?: Date } }) => {
        for (const a of row.approvers) {
          a.state = args.data.state ?? a.state;
          a.requestedAt = args.data.requestedAt ?? a.requestedAt;
        }
        return Promise.resolve({ count: 1 });
      }) as never);

      await caller(db).decision.setStatus({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID, status: "PROPOSED" });

      expect(await emittedApprovals()).toEqual([
        expect.objectContaining({ kind: "requested", recipientUserIds: [OTHER_ID] }),
      ]);
    });
  });

  describe("the Decision Log: waiting on, and the waiting-on-me filter", () => {
    /** A list row as `listForWorkspace` selects it. */
    const listRow = (overrides: Record<string, unknown> = {}) => ({
      id: DECISION_ID,
      workspaceId: WORKSPACE_ID,
      number: 7,
      title: null,
      statement: "The classifier may raise an Alert",
      status: "PROPOSED",
      evidence: [],
      tags: [],
      supersededBy: null,
      approvers: [] as Array<ReturnType<typeof approver>>,
      ...overrides,
    });

    it("rows say who a proposed decision is waiting on and who is blocked, and never carry raw approver rows", async () => {
      withWorkspaceRole(db, "member");
      db.decision.findMany.mockResolvedValue([
        listRow({ approvers: [approver({ userId: OTHER_ID, label: "Pat Reviewer" }), positionApprover([])] }),
        listRow({ id: "dec-2", number: 8, approvers: [] }),
      ] as never);

      const rows = await caller(db).decision.list({ workspaceId: WORKSPACE_ID });

      expect(rows[0]).toMatchObject({
        label: "D-0007",
        waitingOn: ["Pat Reviewer"],
        blocked: ["Project Lead"],
        waitingOnMe: false,
      });
      expect(rows[1]).toMatchObject({ label: "D-0008", waitingOn: [], blocked: [], waitingOnMe: false });
      expect(rows[0]).not.toHaveProperty("approvers");
      // Only approvers who have not approved are read for the row.
      const args = db.decision.findMany.mock.calls[0]![0] as { select: { approvers: { where: unknown } } };
      expect(args.select.approvers.where).toEqual({ state: { not: "APPROVED" } });
    });

    it("each row says whether it is waiting on the caller: named, or a person holding the Position, and not yet answered", async () => {
      withWorkspaceRole(db, "member");
      db.decision.findMany.mockResolvedValue([
        listRow({ approvers: [approver()] }),
        listRow({ id: "dec-2", number: 8, approvers: [{ ...positionApprover([{ userId: USER_ID }]), decisionId: "dec-2" }] }),
        // Declined by the caller: it waits on its owner now, not on them.
        listRow({ id: "dec-3", number: 9, approvers: [{ ...approver({ state: "DECLINED" }), decisionId: "dec-3" }] }),
        listRow({
          id: "dec-4",
          number: 10,
          approvers: [{ ...approver({ userId: OTHER_ID, label: "Pat Reviewer" }), decisionId: "dec-4" }],
        }),
      ] as never);

      const rows = await caller(db).decision.list({ workspaceId: WORKSPACE_ID });

      expect(rows.map((row) => [row.label, row.waitingOnMe])).toEqual([
        ["D-0007", true],
        ["D-0008", true],
        ["D-0009", false],
        ["D-0010", false],
      ]);
    });

    it("an open question or a decided decision waits on nobody, whatever its rows say", async () => {
      withWorkspaceRole(db, "member");
      const pending = [approver({ userId: OTHER_ID, label: "Pat Reviewer" })];
      db.decision.findMany.mockResolvedValue([
        listRow({ status: "OPEN", approvers: pending }),
        listRow({ id: "dec-2", number: 8, status: "DEPRECATED", approvers: pending }),
      ] as never);

      const rows = await caller(db).decision.list({ workspaceId: WORKSPACE_ID });

      expect(rows.map((row) => row.waitingOn)).toEqual([[], []]);
      expect(db.workspaceUser.findMany).not.toHaveBeenCalled();
    });

    it("waitingOnMe narrows the caller's visible set with the shared WHERE", async () => {
      withWorkspaceRole(db, "member");
      db.decision.findMany.mockResolvedValue([] as never);

      await caller(db).decision.list({ workspaceId: WORKSPACE_ID, waitingOnMe: true });

      const { where } = db.decision.findMany.mock.calls[0]![0] as { where: { AND: unknown[] } };
      // The access WHERE still comes first: the filter only ever narrows.
      expect(where.AND[0]).toMatchObject({ workspaceId: WORKSPACE_ID, reviewState: "CONFIRMED" });
      expect(where.AND).toContainEqual(awaitingMyApprovalWhere(USER_ID));
    });

    it("without waitingOnMe the list query carries no approval filter", async () => {
      withWorkspaceRole(db, "member");
      db.decision.findMany.mockResolvedValue([] as never);

      await caller(db).decision.list({ workspaceId: WORKSPACE_ID });

      const { where } = db.decision.findMany.mock.calls[0]![0] as { where: { AND: unknown[] } };
      expect(where.AND).not.toContainEqual(awaitingMyApprovalWhere(USER_ID));
    });
  });

  describe("reading", () => {
    it("get lists the approvers, who the decision is waiting on, and whether the caller may answer", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [
        approver({ state: "APPROVED", respondedAt: new Date("2026-12-01T10:00:00.000Z"), respondedBy: { id: USER_ID, name: "James" } }),
        approver({ id: "appr-2", userId: OTHER_ID, label: "Pat Reviewer" }),
      ]);

      const result = await caller(db).decision.get({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });

      expect(result.approvers).toEqual([
        expect.objectContaining({ id: "appr-1", kind: "user", label: "James", state: "APPROVED", respondedByName: "James", isMine: true }),
        expect.objectContaining({ id: "appr-2", kind: "user", label: "Pat Reviewer", state: "PENDING", isMine: false }),
      ]);
      expect(result.waitingOn).toEqual(["Pat Reviewer"]);
      expect(result.blocked).toEqual([]);
      expect(result.canRespond).toBe(true);
      expect(result.approvalsLive).toBe(true);
      expect(result.canEditApprovers).toBe(true);
      // A member names approvers but does not remove them (OD-1).
      expect(result.canRemoveApprovers).toBe(false);
    });

    it("a decision with no approvers reads as before, with empty approval fields", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, []);

      const result = await caller(db).decision.get({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });

      expect(result).toMatchObject({ approvers: [], waitingOn: [], blocked: [], canRespond: false });
      // No membership lookups are spent on a decision nobody has to approve.
      expect(db.workspaceUser.findMany).not.toHaveBeenCalled();
    });

    it("once a decision is accepted its approvers are history: nothing is waiting", async () => {
      withWorkspaceRole(db, "member");
      withDecision(db, [approver({ userId: OTHER_ID, label: "Pat Reviewer" })], { status: "ACCEPTED" });

      const result = await caller(db).decision.get({ workspaceId: WORKSPACE_ID, decisionId: DECISION_ID });

      expect(result.waitingOn).toEqual([]);
      expect(result.canRespond).toBe(false);
      expect(result.canEditApprovers).toBe(false);
    });
  });
});

describe("canRemoveApprover (OD-1)", () => {
  // Decided 2026-12-07: a workspace admin or owner removes a required
  // approver, and nobody else does.
  it("lets a workspace admin or owner remove a required approver", () => {
    expect(canRemoveApprover({ canEdit: true, isOwner: false, workspaceRole: "admin" })).toBe(true);
    expect(canRemoveApprover({ canEdit: true, isOwner: false, workspaceRole: "owner" })).toBe(true);
  });

  it("refuses a member with edit access, even the Decision's owner", () => {
    expect(canRemoveApprover({ canEdit: true, isOwner: false, workspaceRole: "member" })).toBe(false);
    expect(canRemoveApprover({ canEdit: true, isOwner: true, workspaceRole: "member" })).toBe(false);
  });

  it("refuses someone without edit access, whatever else they are", () => {
    expect(canRemoveApprover({ canEdit: false, isOwner: false, workspaceRole: "viewer" })).toBe(false);
    expect(canRemoveApprover({ canEdit: false, isOwner: true, workspaceRole: "owner" })).toBe(false);
    expect(canRemoveApprover({ canEdit: false, isOwner: false, workspaceRole: null })).toBe(false);
  });
});

describe("approvalSummary", () => {
  const row = (overrides: Partial<ResolvedApprover>): ResolvedApprover => ({
    ...approver(),
    kind: "user",
    eligibleUserIds: [USER_ID],
    blockedReason: null,
    ...overrides,
  });

  it("lists who has not approved, and leaves out who has", () => {
    const summary = approvalSummary(
      [
        row({ label: "Ana", state: "APPROVED", eligibleUserIds: ["ana"] }),
        row({ label: "Ben", state: "PENDING", eligibleUserIds: ["ben"] }),
        row({ label: "Cy", state: "DECLINED", eligibleUserIds: ["cy"] }),
      ],
      "ben",
    );
    expect(summary).toEqual({ waitingOn: ["Ben", "Cy"], blocked: [], canRespond: true });
  });

  it("lists a row nobody can answer as blocked, not as waiting", () => {
    const summary = approvalSummary(
      [row({ label: "Project Lead", kind: "removed", eligibleUserIds: [], blockedReason: "no holder" })],
      USER_ID,
    );
    expect(summary).toEqual({ waitingOn: [], blocked: ["Project Lead"], canRespond: false });
  });

  it("a viewer who is not an approver cannot respond, and no viewer cannot either", () => {
    const rows = [row({ eligibleUserIds: ["someone"] })];
    expect(approvalSummary(rows, "nobody").canRespond).toBe(false);
    expect(approvalSummary(rows, null).canRespond).toBe(false);
  });

  it("no rows is nothing to wait on", () => {
    expect(approvalSummary([], USER_ID)).toEqual({ waitingOn: [], blocked: [], canRespond: false });
  });
});
