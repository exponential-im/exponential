import { Prisma, type PrismaClient } from "@prisma/client";

export type AgentRunEventKind = "status" | "tool_call" | "tool_result" | "text" | "log" | "error";

interface AppendRunEventInput {
  runId: string;
  kind: AgentRunEventKind;
  payload: Prisma.InputJsonValue;
  isHeartbeat?: boolean;
}

/**
 * How many times `appendRunEvent` picks a new `seq` after another writer took
 * the one it chose. A collision needs a runner batch landing at the same
 * moment, so two attempts almost always do; the bound stops a loop that
 * cannot win from running for ever.
 */
export const APPEND_SEQ_ATTEMPTS = 5;

/**
 * Append one event to a run's log (ADR-0067, Agent PRD D5): `seq` is
 * monotonic per run — the next after the current max. Every append is the
 * run's heartbeat (`lastEventAt`), and a `tool_call` bumps `toolCallCount`,
 * which is what the pill shows live.
 *
 * The read of the max and the insert do not lock anything: at READ COMMITTED
 * another writer can store the same `seq` in between, and the insert then
 * fails on `@@unique([runId, seq])`. A local runner does exactly that: it
 * numbers its own events (`appendRunEvents`) while the app appends its own
 * (`finish`, `cancel`, the sweep). So a unique error on the insert means
 * "that number is taken": the whole transaction is tried again with a fresh
 * max, up to `APPEND_SEQ_ATTEMPTS` times. A retry, not a lock on the run row,
 * because the runner picks its numbers on its own machine: no server lock can
 * stop it from sending a number the app is about to use. Any other error is
 * thrown at once.
 *
 * `isHeartbeat: false` writes the event and leaves `lastEventAt` alone. The
 * sweep uses it when it returns a run to the queue: that event records that
 * nobody is working the run, so it must not read as a sign of life.
 */
export async function appendRunEvent(
  db: PrismaClient,
  input: AppendRunEventInput,
): Promise<{ id: string; seq: number }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await appendRunEventOnce(db, input);
    } catch (err) {
      if (attempt >= APPEND_SEQ_ATTEMPTS || !isSeqTaken(err)) throw err;
    }
  }
}

async function appendRunEventOnce(
  db: PrismaClient,
  input: AppendRunEventInput,
): Promise<{ id: string; seq: number }> {
  const isHeartbeat = input.isHeartbeat ?? true;
  return db.$transaction(async (tx) => {
    const last = await tx.agentRunEvent.aggregate({
      where: { runId: input.runId },
      _max: { seq: true },
    });
    const seq = (last._max.seq ?? 0) + 1;
    const event = await tx.agentRunEvent.create({
      data: { runId: input.runId, seq, kind: input.kind, payload: input.payload },
      select: { id: true, seq: true },
    });
    if (isHeartbeat || input.kind === "tool_call") {
      await tx.agentRun.update({
        where: { id: input.runId },
        data: {
          ...(isHeartbeat ? { lastEventAt: new Date() } : {}),
          ...(input.kind === "tool_call" ? { toolCallCount: { increment: 1 } } : {}),
        },
      });
    }
    return event;
  });
}

/**
 * The insert lost `(runId, seq)` to another writer. The only unique write in
 * `appendRunEventOnce` is the event insert, so P2002 there means the `seq`.
 */
function isSeqTaken(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/**
 * `appendRunEvent` for an event written after the run's status already
 * changed (a finish, a cancel, a timeout, a question, a requeue). The status
 * row is the truth and is already saved; the event is the transcript's copy
 * of it. If the event cannot be written, the caller must still run what
 * follows — the usage record, `onRunFinished` (notification, activity, time
 * entry) — and must not answer with an error it cannot retry, because the run
 * is no longer RUNNING. So a failure is logged and `null` comes back.
 */
export async function tryAppendRunEvent(
  db: PrismaClient,
  input: AppendRunEventInput,
): Promise<{ id: string; seq: number } | null> {
  try {
    return await appendRunEvent(db, input);
  } catch (err) {
    console.error("[agentRuns] run event not written after the status change", {
      runId: input.runId,
      kind: input.kind,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export interface RunnerEventInput {
  seq: number;
  kind: AgentRunEventKind;
  payload: Prisma.InputJsonValue;
}

/**
 * Append a batch of events a local runner numbered itself (Agent PRD V2). The
 * runner owns `seq` for its run, so a retried batch is idempotent: rows whose
 * seq already exists are skipped (`createMany` + `skipDuplicates` on
 * `@@unique([runId, seq])`), and `toolCallCount` grows only by the
 * `tool_call` events that were actually new. Any batch — even one that was
 * entirely a replay — is still the run's heartbeat.
 */
export async function appendRunEvents(
  db: PrismaClient,
  input: { runId: string; events: RunnerEventInput[] },
): Promise<{ inserted: number; newToolCalls: number }> {
  if (input.events.length === 0) {
    await db.agentRun.update({ where: { id: input.runId }, data: { lastEventAt: new Date() } });
    return { inserted: 0, newToolCalls: 0 };
  }
  return db.$transaction(async (tx) => {
    const existing = await tx.agentRunEvent.findMany({
      where: { runId: input.runId, seq: { in: input.events.map((e) => e.seq) } },
      select: { seq: true },
    });
    const seen = new Set(existing.map((e) => e.seq));
    const fresh = input.events.filter((e) => !seen.has(e.seq));
    const result = fresh.length
      ? await tx.agentRunEvent.createMany({
          data: fresh.map((e) => ({ runId: input.runId, seq: e.seq, kind: e.kind, payload: e.payload })),
          skipDuplicates: true,
        })
      : { count: 0 };
    const newToolCalls = fresh.filter((e) => e.kind === "tool_call").length;
    await tx.agentRun.update({
      where: { id: input.runId },
      data: {
        lastEventAt: new Date(),
        ...(newToolCalls > 0 ? { toolCallCount: { increment: newToolCalls } } : {}),
      },
    });
    return { inserted: result.count, newToolCalls };
  });
}
