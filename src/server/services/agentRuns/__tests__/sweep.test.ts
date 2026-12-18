/**
 * The minute sweep (ADR-0067, Agent PRD D4): stale RUNNING rows time out
 * (heartbeat, else startedAt, older than five minutes) with a status event;
 * QUEUED rows are retried only once older than a minute. A stale local run
 * (ADR-0091) returns to the queue once, and times out the second time.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

// The finish hook (notification, activity, time entry) is covered by finish.test.ts.
const finishMock = vi.fn().mockResolvedValue(undefined);
vi.mock("../finish", () => ({ onRunFinished: (...args: unknown[]) => finishMock(...args) }));
// dispatch.ts reports a run's unreadable scope; the reporter pulls in ~/server/db.
vi.mock("~/server/utils/reportHandledErrorServer", () => ({ reportHandledErrorServer: vi.fn() }));

vi.hoisted(() => {
  process.env.AUTH_SECRET ??= "test-secret-for-unit-tests";
  process.env.MASTRA_API_URL = "http://mastra.test:4111";
});

const { sweepAgentRuns } = await import("../sweep");

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const NOW = new Date("2026-10-10T12:00:00Z");

describe("sweepAgentRuns", () => {
  beforeEach(() => {
    mockReset(db);
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 3 } } as never);
    db.agentRunEvent.create.mockResolvedValue({ id: "ev", seq: 4 } as never);
    db.agentRun.update.mockResolvedValue({} as never);
    // findMany is called twice: stale RUNNING rows, then QUEUED rows to dispatch.
    db.agentRun.findMany.mockResolvedValueOnce([{ id: "stale-1", executor: "MASTRA" }] as never).mockResolvedValueOnce([] as never);
    db.agentRun.updateMany.mockResolvedValue({ count: 1 } as never);
  });

  it("times out RUNNING rows with no heartbeat for five minutes, guarded on status, with a status event", async () => {
    const result = await sweepAgentRuns(db, NOW);

    expect(result.timedOut).toEqual(["stale-1"]);
    const staleWhere = (db.agentRun.findMany.mock.calls[0]?.[0] as { where: { status: string; OR: unknown[] } }).where;
    expect(staleWhere.status).toBe("RUNNING");
    const cutoff = new Date(NOW.getTime() - 5 * 60 * 1000);
    expect(staleWhere.OR).toEqual([
      { lastEventAt: { lt: cutoff } },
      { lastEventAt: null, startedAt: { lt: cutoff } },
    ]);
    expect(db.agentRun.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "stale-1", status: "RUNNING" },
      data: { status: "TIMED_OUT", finishedAt: NOW },
    });
    expect(db.agentRunEvent.create.mock.calls[0]?.[0]).toMatchObject({
      data: { runId: "stale-1", kind: "status", payload: { status: "TIMED_OUT" } },
    });
  });

  it("a hosted run times out as before: no requeue, and its event log is not read", async () => {
    const result = await sweepAgentRuns(db, NOW);

    expect(result.timedOut).toEqual(["stale-1"]);
    expect(result.requeued).toEqual([]);
    expect(db.agentRunEvent.findFirst).not.toHaveBeenCalled();
    expect(db.agentRun.updateMany).toHaveBeenCalledTimes(1);
    expect(db.agentRun.updateMany.mock.calls[0]?.[0]).toMatchObject({ data: { status: "TIMED_OUT" } });
  });

  it("does not record a timeout for a run that finished between the read and the write", async () => {
    db.agentRun.updateMany.mockResolvedValue({ count: 0 } as never);
    const result = await sweepAgentRuns(db, NOW);
    expect(result.timedOut).toEqual([]);
    expect(db.agentRunEvent.create).not.toHaveBeenCalled();
  });

  it("retries only QUEUED rows older than a minute", async () => {
    await sweepAgentRuns(db, NOW);
    const queuedWhere = (db.agentRun.findMany.mock.calls[1]?.[0] as { where: Record<string, unknown> }).where;
    expect(queuedWhere).toMatchObject({
      status: "QUEUED",
      executor: "MASTRA",
      createdAt: { lt: new Date(NOW.getTime() - 60 * 1000) },
    });
  });
});

describe("sweep → finish hook", () => {
  it("runs the finish hook for each timed-out run", async () => {
    mockReset(db);
    finishMock.mockClear();
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 0 } } as never);
    db.agentRunEvent.create.mockResolvedValue({ id: "ev", seq: 1 } as never);
    db.agentRun.update.mockResolvedValue({} as never);
    db.agentRun.findMany.mockResolvedValueOnce([{ id: "stale-1", executor: "MASTRA" }] as never).mockResolvedValueOnce([] as never);
    db.agentRun.updateMany.mockResolvedValue({ count: 1 } as never);
    await sweepAgentRuns(db, NOW);
    expect(finishMock).toHaveBeenCalledWith(db, "stale-1");
  });
});

describe("sweep · an event that cannot be written", () => {
  it("still runs the finish hook, and goes on to the next stale run", async () => {
    mockReset(db);
    finishMock.mockClear();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 0 } } as never);
    db.agentRunEvent.create.mockRejectedValue(new Error("connection reset"));
    db.agentRun.update.mockResolvedValue({} as never);
    db.agentRun.findMany
      .mockResolvedValueOnce([{ id: "stale-1", executor: "MASTRA" }, { id: "stale-2", executor: "MASTRA" }] as never)
      .mockResolvedValueOnce([] as never);
    db.agentRun.updateMany.mockResolvedValue({ count: 1 } as never);

    const result = await sweepAgentRuns(db, NOW);

    expect(result.timedOut).toEqual(["stale-1", "stale-2"]);
    expect(finishMock).toHaveBeenCalledWith(db, "stale-1");
    expect(finishMock).toHaveBeenCalledWith(db, "stale-2");
    error.mockRestore();
  });
});

describe("sweepAgentRuns · a local run whose runner went silent (ADR-0091)", () => {
  const cutoff = new Date(NOW.getTime() - 5 * 60 * 1000);

  beforeEach(() => {
    mockReset(db);
    finishMock.mockClear();
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 3 } } as never);
    db.agentRunEvent.create.mockResolvedValue({ id: "ev", seq: 4 } as never);
    db.agentRun.update.mockResolvedValue({} as never);
    db.agentRun.findMany
      .mockResolvedValueOnce([{ id: "local-1", executor: "LOCAL_CLI" }] as never)
      .mockResolvedValueOnce([] as never);
    db.agentRun.updateMany.mockResolvedValue({ count: 1 } as never);
    // No `requeued` event yet: this is the first silence.
    db.agentRunEvent.findFirst.mockResolvedValue(null);
  });

  it("the first silence returns the run to the queue with its claim cleared, and writes one event", async () => {
    const result = await sweepAgentRuns(db, NOW);

    expect(result.requeued).toEqual(["local-1"]);
    expect(result.timedOut).toEqual([]);
    // The record of an earlier requeue is the run's own event log.
    expect(db.agentRunEvent.findFirst.mock.calls[0]?.[0]).toMatchObject({
      where: { runId: "local-1", kind: "status", payload: { path: ["requeued"], equals: true } },
    });
    // One guarded write: still RUNNING, still a local run, still silent.
    expect(db.agentRun.updateMany).toHaveBeenCalledTimes(1);
    expect(db.agentRun.updateMany.mock.calls[0]?.[0]).toEqual({
      where: {
        id: "local-1",
        status: "RUNNING",
        executor: "LOCAL_CLI",
        OR: [{ lastEventAt: { lt: cutoff } }, { lastEventAt: null, startedAt: { lt: cutoff } }],
      },
      data: { status: "QUEUED", claimedBy: null, startedAt: null, lastEventAt: null },
    });
    expect(db.agentRunEvent.create).toHaveBeenCalledTimes(1);
    expect(db.agentRunEvent.create.mock.calls[0]?.[0]).toMatchObject({
      data: { runId: "local-1", seq: 4, kind: "status", payload: { status: "QUEUED", requeued: true } },
    });
    // The event is not a heartbeat: lastEventAt stays cleared.
    expect(db.agentRun.update).not.toHaveBeenCalled();
    // The run is not finished: no notification, no activity, no time entry.
    expect(finishMock).not.toHaveBeenCalled();
  });

  it("the second silence marks the run TIMED_OUT, as for any other run", async () => {
    db.agentRunEvent.findFirst.mockResolvedValue({ id: "ev-requeued" } as never);

    const result = await sweepAgentRuns(db, NOW);

    expect(result.timedOut).toEqual(["local-1"]);
    expect(result.requeued).toEqual([]);
    expect(db.agentRun.updateMany).toHaveBeenCalledTimes(1);
    expect(db.agentRun.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: "local-1", status: "RUNNING" },
      data: { status: "TIMED_OUT", finishedAt: NOW, error: "No heartbeat for 5 minutes" },
    });
    expect(db.agentRunEvent.create.mock.calls[0]?.[0]).toMatchObject({
      data: { runId: "local-1", kind: "status", payload: { status: "TIMED_OUT" } },
    });
    expect(finishMock).toHaveBeenCalledWith(db, "local-1");
  });

  it("a heartbeat or a finish that landed since the read wins: nothing is requeued, no event", async () => {
    db.agentRun.updateMany.mockResolvedValue({ count: 0 } as never);

    const result = await sweepAgentRuns(db, NOW);

    expect(result.requeued).toEqual([]);
    expect(result.timedOut).toEqual([]);
    expect(db.agentRunEvent.create).not.toHaveBeenCalled();
    expect(finishMock).not.toHaveBeenCalled();
  });

  it("handles a hosted run and a local run in the same sweep, each by its own rule", async () => {
    db.agentRun.findMany.mockReset();
    db.agentRun.findMany
      .mockResolvedValueOnce([
        { id: "hosted-1", executor: "MASTRA" },
        { id: "local-1", executor: "LOCAL_CLI" },
      ] as never)
      .mockResolvedValueOnce([] as never);

    const result = await sweepAgentRuns(db, NOW);

    expect(result.timedOut).toEqual(["hosted-1"]);
    expect(result.requeued).toEqual(["local-1"]);
    expect(finishMock).toHaveBeenCalledTimes(1);
    expect(finishMock).toHaveBeenCalledWith(db, "hosted-1");
  });
});
