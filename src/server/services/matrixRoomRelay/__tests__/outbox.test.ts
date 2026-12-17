/**
 * The Room outbox (ADR-0094): one row per change of a Room run, placed in
 * the mention's thread, idempotent per (run, change), and a no-op for a run
 * that works any other Action. Mocked Prisma.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@prisma/client";

vi.mock("~/server/utils/reportHandledErrorServer", () => ({ reportHandledErrorServer: vi.fn() }));

const { recordRoomRunChange, readRoomOutbox, acknowledgeRoomOutbox, recordUnclaimedNotices, recordMissedFinals, composeOutboxBody } =
  await import("../outbox");

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const ROOM = "!team:syntro.fi";
const roomRun = {
  id: "run-1",
  actionId: "action-1",
  status: "SUCCEEDED",
  executor: "LOCAL_CLI",
  summary: "Friday: budget, hiring.",
  error: null,
  agent: { name: "Aria", owner: { name: "James" }, assistant: { name: "Aria" } },
  action: {
    sourceType: "matrix_thread",
    sourceId: `${ROOM}:$root:asst-1:proj-1`,
    workspace: { slug: "acme" },
    project: null,
  },
};
const PLACE = { roomId: ROOM, threadRootEventId: "$root", mentionEventId: "$mention" };

beforeEach(() => {
  mockReset(db);
  db.agentRun.findUnique.mockResolvedValue(roomRun as never);
  db.matrixRoomOutbox.create.mockResolvedValue({ id: "row-1" } as never);
});

describe("recordRoomRunChange", () => {
  it("writes nothing for a run that works another kind of Action", async () => {
    db.agentRun.findUnique.mockResolvedValue({ ...roomRun, action: { ...roomRun.action, sourceType: null } } as never);
    expect(await recordRoomRunChange(db, { runId: "run-1", kind: "succeeded" })).toBeNull();
    expect(db.matrixRoomOutbox.create).not.toHaveBeenCalled();
  });

  it("places a later change where the run's first row is, and posts the summary under the Assistant's and owner's names", async () => {
    db.matrixRoomOutbox.findFirst.mockResolvedValue(PLACE as never);

    expect(await recordRoomRunChange(db, { runId: "run-1", kind: "succeeded" })).toBe("row-1");
    expect(db.matrixRoomOutbox.create).toHaveBeenCalledWith({
      data: {
        runId: "run-1",
        actionId: "action-1",
        ...PLACE,
        kind: "succeeded",
        body: "**Aria** (James's assistant): Friday: budget, hiring.",
      },
      select: { id: true },
    });
  });

  it("falls back to the Room Action's thread when the run has no row yet", async () => {
    db.matrixRoomOutbox.findFirst.mockResolvedValue(null);
    await recordRoomRunChange(db, { runId: "run-1", kind: "queued" });
    expect(db.matrixRoomOutbox.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ roomId: ROOM, threadRootEventId: "$root", mentionEventId: "$root", body: null }),
    }));
  });

  it("records a change once: a second write of the same change is a no-op", async () => {
    db.matrixRoomOutbox.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "x" }),
    );
    expect(await recordRoomRunChange(db, { runId: "run-1", kind: "succeeded", place: PLACE })).toBeNull();
  });

  it("never throws: the run's own state write must not fail because of the relay", async () => {
    db.agentRun.findUnique.mockRejectedValue(new Error("db down"));
    await expect(recordRoomRunChange(db, { runId: "run-1", kind: "succeeded" })).resolves.toBeNull();
  });
});

describe("what each change posts", () => {
  const run = roomRun as never;
  const url = "/w/acme/actions/action-1";

  it("queued, claimed and cancelled are reactions only", () => {
    expect(composeOutboxBody(run, "queued")).toBeNull();
    expect(composeOutboxBody(run, "claimed")).toBeNull();
    expect(composeOutboxBody(run, "cancelled")).toBeNull();
  });

  it("not claimed: the owner's app is not open, the question is kept, with a link to run it in the cloud", () => {
    const body = composeOutboxBody(run, "not_claimed")!;
    expect(body).toContain("James's Exponential app is not open. I've kept this question, and it runs when the app opens.");
    expect(body).toContain(url);
    expect(body).toContain("run it in the cloud instead");
  });

  it("waiting on the owner: the question, under the Assistant's name", () => {
    expect(composeOutboxBody(run, "waiting_on_owner", "Which room, A or B?")).toMatch(
      /^\*\*Aria\*\* \(James's assistant\) asks: Which room, A or B\?\n\n\[Answer in Exponential\]\(.*\/w\/acme\/actions\/action-1\)$/,
    );
  });

  it("failed and timed out: the reason and a link to the Room Action", () => {
    const failed = composeOutboxBody({ ...roomRun, error: "Mastra returned 500" } as never, "failed")!;
    expect(failed).toMatch(/^\*\*Aria\*\* \(James's assistant\) could not finish: Mastra returned 500\. \[Open the Action\]/);
    expect(failed).toContain(url);
    const timedOut = composeOutboxBody({ ...roomRun, error: "No heartbeat for 5 minutes" } as never, "timed_out")!;
    expect(timedOut).toContain("stopped: No heartbeat for 5 minutes.");
    expect(timedOut).toContain(url);
  });
});

describe("recordUnclaimedNotices", () => {
  it("writes one notice for each local Room run still queued after 60 seconds, and never touches the run", async () => {
    const now = new Date("2026-12-17T10:01:00Z");
    db.agentRun.findMany.mockResolvedValue([{ id: "run-1" }] as never);
    db.matrixRoomOutbox.findFirst.mockResolvedValue(PLACE as never);

    expect(await recordUnclaimedNotices(db, now)).toBe(1);
    expect(db.agentRun.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        status: "QUEUED",
        executor: "LOCAL_CLI",
        createdAt: { lte: new Date("2026-12-17T10:00:00Z") },
        action: { sourceType: "matrix_thread" },
        roomOutbox: { none: { kind: "not_claimed" } },
      },
    }));
    expect(db.matrixRoomOutbox.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kind: "not_claimed", mentionEventId: "$mention" }),
    }));
    // Never cancelled, never moved: the run waits for the app or for the owner's choice.
    expect(db.agentRun.updateMany).not.toHaveBeenCalled();
    expect(db.agentRun.update).not.toHaveBeenCalled();
  });
});

describe("recordMissedFinals", () => {
  it("writes the final row of a run that was cancelled without the finish hook", async () => {
    const now = new Date("2026-12-17T10:00:00Z");
    db.agentRun.findMany.mockResolvedValue([{ id: "run-1", status: "CANCELLED" }] as never);
    db.matrixRoomOutbox.findFirst.mockResolvedValue(PLACE as never);

    expect(await recordMissedFinals(db, now)).toBe(1);
    expect(db.agentRun.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        status: { in: ["SUCCEEDED", "FAILED", "TIMED_OUT", "CANCELLED"] },
        finishedAt: { gte: new Date("2026-12-16T10:00:00Z") },
        action: { sourceType: "matrix_thread" },
        roomOutbox: { none: { kind: { in: ["succeeded", "failed", "timed_out", "cancelled"] } } },
      },
    }));
    expect(db.matrixRoomOutbox.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ ...PLACE, kind: "cancelled", body: null }),
    }));
  });

  it("delivers an answer whose first write failed, at the Action's last mention", async () => {
    db.agentRun.findMany.mockResolvedValue([{ id: "run-1", status: "SUCCEEDED" }] as never);
    // The run has no row of its own; its Action has one.
    db.matrixRoomOutbox.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(PLACE as never);

    expect(await recordMissedFinals(db)).toBe(1);
    expect(db.matrixRoomOutbox.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { actionId: "action-1" }, orderBy: { createdAt: "desc" } }),
    );
    expect(db.matrixRoomOutbox.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        mentionEventId: "$mention",
        kind: "succeeded",
        body: "**Aria** (James's assistant): Friday: budget, hiring.",
      }),
    }));
  });
});

describe("read and acknowledge", () => {
  it("reads unposted rows oldest first", async () => {
    db.matrixRoomOutbox.findMany.mockResolvedValue([] as never);
    await readRoomOutbox(db);
    expect(db.matrixRoomOutbox.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { postedAt: null },
      orderBy: { createdAt: "asc" },
      take: 50,
    }));
  });

  it("stamps only rows not yet posted", async () => {
    db.matrixRoomOutbox.updateMany.mockResolvedValue({ count: 1 } as never);
    const now = new Date("2026-12-17T10:00:00Z");
    expect(await acknowledgeRoomOutbox(db, ["row-1", "row-2"], now)).toBe(1);
    expect(db.matrixRoomOutbox.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["row-1", "row-2"] }, postedAt: null },
      data: { postedAt: now },
    });
    expect(await acknowledgeRoomOutbox(db, [])).toBe(0);
  });
});
