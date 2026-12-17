/**
 * Matrix room relay V2 (ADR-0094): when a Room run ends, the mentions its
 * owner wrote while it worked start exactly one follow-up run. Mocked Prisma.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

const recordMock = vi.fn().mockResolvedValue("row-1");
vi.mock("../outbox", () => ({ recordRoomRunChange: (...args: unknown[]) => recordMock(...args) }));
const dispatchMock = vi.fn().mockResolvedValue(undefined);
vi.mock("~/server/services/agentRuns/dispatch", () => ({
  triggerDispatch: (...args: unknown[]) => dispatchMock(...args),
}));
vi.mock("~/server/utils/reportHandledErrorServer", () => ({ reportHandledErrorServer: vi.fn() }));

const { startRoomFollowUpRun } = await import("../followUpRun");
const { formatMentionComment } = await import("../mentionComment");

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const STARTED = new Date("2026-12-17T10:00:00Z");
const ENDED = {
  id: "run-1",
  actionId: "action-1",
  agentId: "agent-1",
  startedAt: STARTED,
  agent: { ownerId: "ada" },
  action: { sourceType: "matrix_thread", sourceId: "!team:syntro.fi:$root:asst-1:proj-1" },
};
const mention = (id: string, eventId: string) => ({
  id,
  content: formatMentionComment({ roomId: "!team:syntro.fi", eventId, body: "@zoe and?", newMessages: [] }),
});

beforeEach(() => {
  mockReset(db);
  recordMock.mockClear();
  dispatchMock.mockClear();
  db.agentRun.findUnique.mockResolvedValue(ENDED as never);
  db.agentRun.findFirst.mockResolvedValue({ id: "run-1" } as never);
  db.actionComment.findMany.mockResolvedValue([mention("c-2", "$m2"), mention("c-3", "$m3")] as never);
  db.externalAgent.findFirst.mockResolvedValue({ executor: "LOCAL_CLI" } as never);
  db.agentRun.create.mockImplementation(((args: { data: { agentId: string; executor: string } }) =>
    Promise.resolve({ id: "run-2", agentId: args.data.agentId, executor: args.data.executor })) as never);
});

describe("startRoomFollowUpRun", () => {
  it("starts one run for all the mentions, which wakes on the first and shows on the newest", async () => {
    expect(await startRoomFollowUpRun(db, "run-1")).toBe("run-2");

    expect(db.actionComment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ actionId: "action-1", authorId: "ada", createdAt: { gte: STARTED } }),
    }));
    expect(db.agentRun.create).toHaveBeenCalledTimes(1);
    expect(db.agentRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        actionId: "action-1", agentId: "agent-1", requestedById: "ada", executor: "LOCAL_CLI",
        predecessorId: "run-1", wakeCommentId: "c-2",
      },
    }));
    expect(recordMock).toHaveBeenCalledWith(db, {
      runId: "run-2",
      kind: "queued",
      place: { roomId: "!team:syntro.fi", threadRootEventId: "$root", mentionEventId: "$m3" },
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("kicks the dispatcher for a hosted run", async () => {
    db.externalAgent.findFirst.mockResolvedValue({ executor: "MASTRA" } as never);
    await startRoomFollowUpRun(db, "run-1");
    await vi.waitFor(() => expect(dispatchMock).toHaveBeenCalledWith("run-2"));
  });

  it.each([
    ["nobody mentioned the bot meanwhile", () => db.actionComment.findMany.mockResolvedValue([])],
    ["a newer run is there", () => db.agentRun.findFirst.mockResolvedValue({ id: "run-2" } as never)],
    ["the run never started", () => db.agentRun.findUnique.mockResolvedValue({ ...ENDED, startedAt: null } as never)],
    ["it is not a Room run", () =>
      db.agentRun.findUnique.mockResolvedValue({ ...ENDED, action: { sourceType: null, sourceId: null } } as never)],
    ["the Assistant was retired", () => db.externalAgent.findFirst.mockResolvedValue(null)],
  ])("starts nothing when %s", async (_why, arrange) => {
    arrange();
    expect(await startRoomFollowUpRun(db, "run-1")).toBeNull();
    expect(db.agentRun.create).not.toHaveBeenCalled();
  });

  it("never throws: a finished run stays finished", async () => {
    db.actionComment.findMany.mockRejectedValue(new Error("db down"));
    expect(await startRoomFollowUpRun(db, "run-1")).toBeNull();
  });
});
