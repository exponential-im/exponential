/**
 * The run event log (ADR-0067, Agent PRD D5): seq is monotonic per run, every
 * append is a heartbeat, and a tool_call bumps the live tool count.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@prisma/client";
import { appendRunEvent, appendRunEvents, tryAppendRunEvent, APPEND_SEQ_ATTEMPTS } from "../events";

/** What Postgres raises when another writer already holds `(runId, seq)`. */
function seqTaken() {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed on the fields: (`runId`,`seq`)",
    { code: "P2002", clientVersion: "test", meta: { target: ["runId", "seq"] } },
  );
}

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

describe("appendRunEvent", () => {
  beforeEach(() => {
    mockReset(db);
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRunEvent.create.mockImplementation(((args: { data: { seq: number } }) =>
      Promise.resolve({ id: "ev", seq: args.data.seq })) as never);
    db.agentRun.update.mockResolvedValue({} as never);
  });

  it("assigns the next seq after the current max, inside the transaction", async () => {
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 4 } } as never);
    const ev = await appendRunEvent(db, { runId: "run-1", kind: "text", payload: { text: "hi" } });
    expect(ev.seq).toBe(5);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.agentRunEvent.create.mock.calls[0]?.[0]).toMatchObject({
      data: { runId: "run-1", seq: 5, kind: "text", payload: { text: "hi" } },
    });
  });

  it("starts at 1 for a run with no events", async () => {
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: null } } as never);
    const ev = await appendRunEvent(db, { runId: "run-1", kind: "status", payload: { status: "RUNNING" } });
    expect(ev.seq).toBe(1);
  });

  it("a tool_call is a heartbeat and bumps toolCallCount; a text event only heartbeats", async () => {
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 0 } } as never);
    await appendRunEvent(db, { runId: "run-1", kind: "tool_call", payload: { tool: "comment-on-action" } });
    expect(db.agentRun.update.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "run-1" },
      data: { lastEventAt: expect.any(Date), toolCallCount: { increment: 1 } },
    });
    await appendRunEvent(db, { runId: "run-1", kind: "text", payload: { text: "x" } });
    const second = db.agentRun.update.mock.calls[1]?.[0] as { data: Record<string, unknown> };
    expect(second.data).not.toHaveProperty("toolCallCount");
    expect(second.data.lastEventAt).toBeInstanceOf(Date);
  });

  it("an event that is not a heartbeat is stored and leaves lastEventAt alone", async () => {
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 6 } } as never);

    const ev = await appendRunEvent(db, {
      runId: "run-1",
      kind: "status",
      payload: { status: "QUEUED", requeued: true },
      isHeartbeat: false,
    });

    expect(ev.seq).toBe(7);
    expect(db.agentRunEvent.create).toHaveBeenCalledTimes(1);
    expect(db.agentRun.update).not.toHaveBeenCalled();
  });

  it("a tool_call that is not a heartbeat still bumps toolCallCount", async () => {
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 0 } } as never);

    await appendRunEvent(db, { runId: "run-1", kind: "tool_call", payload: { tool: "x" }, isHeartbeat: false });

    const update = db.agentRun.update.mock.calls[0]?.[0] as { data: Record<string, unknown> };
    expect(update.data).toEqual({ toolCallCount: { increment: 1 } });
  });
});

describe("appendRunEvent · a seq another writer took meanwhile", () => {
  // A local runner numbers its own events and sends them through
  // appendRunEvents while the app appends its own (finish, cancel, the
  // sweep). Both can pick the same number: the transaction does not stop it.
  beforeEach(() => {
    mockReset(db);
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRun.update.mockResolvedValue({} as never);
  });

  it("takes the next free seq when the runner stored the one it picked first", async () => {
    // First read: max 4, so it picks 5 — but the runner's batch stores 5 first.
    db.agentRunEvent.aggregate
      .mockResolvedValueOnce({ _max: { seq: 4 } } as never)
      .mockResolvedValueOnce({ _max: { seq: 5 } } as never);
    db.agentRunEvent.create
      .mockRejectedValueOnce(seqTaken())
      .mockImplementationOnce(((args: { data: { seq: number } }) =>
        Promise.resolve({ id: "ev", seq: args.data.seq })) as never);

    const ev = await appendRunEvent(db, { runId: "run-1", kind: "status", payload: { status: "SUCCEEDED" } });

    expect(ev.seq).toBe(6);
    expect(db.agentRunEvent.create).toHaveBeenCalledTimes(2);
    // The failed insert aborted its transaction, so the retry is a new one.
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    // The heartbeat is written once, by the attempt that stored the event.
    expect(db.agentRun.update).toHaveBeenCalledTimes(1);
  });

  it("gives up after a bounded number of attempts and rethrows the unique error", async () => {
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 4 } } as never);
    db.agentRunEvent.create.mockRejectedValue(seqTaken());

    await expect(
      appendRunEvent(db, { runId: "run-1", kind: "text", payload: { text: "x" } }),
    ).rejects.toMatchObject({ code: "P2002" });
    expect(APPEND_SEQ_ATTEMPTS).toBeGreaterThan(1);
    expect(db.agentRunEvent.create).toHaveBeenCalledTimes(APPEND_SEQ_ATTEMPTS);
  });

  it("does not retry any other error", async () => {
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 4 } } as never);
    db.agentRunEvent.create.mockRejectedValue(new Error("connection reset"));

    await expect(
      appendRunEvent(db, { runId: "run-1", kind: "text", payload: { text: "x" } }),
    ).rejects.toThrow("connection reset");
    expect(db.agentRunEvent.create).toHaveBeenCalledTimes(1);
  });
});

describe("tryAppendRunEvent (an event written after the run's status already changed)", () => {
  beforeEach(() => {
    mockReset(db);
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRun.update.mockResolvedValue({} as never);
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 2 } } as never);
  });

  it("returns the stored event like appendRunEvent", async () => {
    db.agentRunEvent.create.mockResolvedValue({ id: "ev", seq: 3 } as never);
    const ev = await tryAppendRunEvent(db, { runId: "run-1", kind: "status", payload: { status: "CANCELLED" } });
    expect(ev).toEqual({ id: "ev", seq: 3 });
  });

  it("logs a failed write and returns null instead of throwing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.agentRunEvent.create.mockRejectedValue(new Error("connection reset"));

    const ev = await tryAppendRunEvent(db, { runId: "run-1", kind: "status", payload: { status: "SUCCEEDED" } });

    expect(ev).toBeNull();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("[agentRuns]"),
      expect.objectContaining({ runId: "run-1", kind: "status" }),
    );
    error.mockRestore();
  });
});

describe("appendRunEvents (local runner batches)", () => {
  beforeEach(() => {
    mockReset(db);
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRunEvent.createMany.mockImplementation(((args: { data: unknown[] }) =>
      Promise.resolve({ count: args.data.length })) as never);
    db.agentRun.update.mockResolvedValue({} as never);
  });

  it("skips seqs already stored and bumps toolCallCount only by the new tool_calls", async () => {
    db.agentRunEvent.findMany.mockResolvedValue([{ seq: 1 }, { seq: 2 }] as never);
    const result = await appendRunEvents(db, {
      runId: "run-1",
      events: [
        { seq: 1, kind: "tool_call", payload: { tool: "a" } },
        { seq: 2, kind: "text", payload: { text: "x" } },
        { seq: 3, kind: "tool_call", payload: { tool: "b" } },
        { seq: 4, kind: "tool_result", payload: { ok: true } },
      ],
    });
    expect(result).toEqual({ inserted: 2, newToolCalls: 1 });
    expect(db.agentRunEvent.createMany.mock.calls[0]?.[0]).toMatchObject({
      data: [{ runId: "run-1", seq: 3 }, { runId: "run-1", seq: 4 }],
      skipDuplicates: true,
    });
    expect(db.agentRun.update.mock.calls[0]?.[0]).toMatchObject({
      data: { lastEventAt: expect.any(Date), toolCallCount: { increment: 1 } },
    });
  });

  it("a fully replayed batch inserts nothing and leaves toolCallCount alone, but still heartbeats", async () => {
    db.agentRunEvent.findMany.mockResolvedValue([{ seq: 7 }] as never);
    const result = await appendRunEvents(db, {
      runId: "run-1",
      events: [{ seq: 7, kind: "tool_call", payload: { tool: "a" } }],
    });
    expect(result).toEqual({ inserted: 0, newToolCalls: 0 });
    expect(db.agentRunEvent.createMany).not.toHaveBeenCalled();
    const data = (db.agentRun.update.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data).not.toHaveProperty("toolCallCount");
    expect(data.lastEventAt).toBeInstanceOf(Date);
  });

  it("an empty batch is just a heartbeat", async () => {
    const result = await appendRunEvents(db, { runId: "run-1", events: [] });
    expect(result).toEqual({ inserted: 0, newToolCalls: 0 });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.agentRun.update).toHaveBeenCalledTimes(1);
  });
});
