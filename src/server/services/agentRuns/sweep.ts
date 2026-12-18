import type { Prisma, PrismaClient } from "@prisma/client";
import { QUEUED_RETRY_AFTER_MS, RUN_HEARTBEAT_TIMEOUT_MS } from "./constants";
import { dispatchQueuedRuns, type DispatchResult } from "./dispatch";
import { tryAppendRunEvent } from "./events";
import { onRunFinished } from "./finish";

export interface SweepResult {
  timedOut: string[];
  /** Local runs whose runner went silent, returned to the queue (ADR-0091). */
  requeued: string[];
  dispatch: DispatchResult;
}

/**
 * The minute cron (ADR-0067, Agent PRD D4): two safety nets behind the
 * `after()` kick.
 *
 *  1. **Timeout.** A RUNNING row whose heartbeat (`lastEventAt`, else
 *     `startedAt`) is older than five minutes is marked TIMED_OUT — the
 *     function that ran it died, or Mastra hung past `maxDuration`. The flag
 *     doubles as a cancel: callbacks refuse a non-RUNNING run and the
 *     dispatcher never overwrites a terminal status, so a zombie's late
 *     results are discarded.
 *
 *     A `LOCAL_CLI` run gets one more chance first (ADR-0091, decided
 *     2026-12-14): its runner is a laptop that slept or an app that quit, and
 *     the next claim can do the work. The first silence returns the run to
 *     the queue (`requeueLocalRun`); the second marks it TIMED_OUT like any
 *     other run.
 *  2. **Queued retry.** QUEUED rows older than a minute are dispatched here;
 *     the kick normally handles them in seconds, this catches a kick that was
 *     lost (CRON_SECRET missing, cold start timeout, deploy mid-request).
 */
export async function sweepAgentRuns(db: PrismaClient, now: Date): Promise<SweepResult> {
  const heartbeatCutoff = new Date(now.getTime() - RUN_HEARTBEAT_TIMEOUT_MS);
  const silentSince: Prisma.AgentRunWhereInput[] = [
    { lastEventAt: { lt: heartbeatCutoff } },
    { lastEventAt: null, startedAt: { lt: heartbeatCutoff } },
  ];
  const stale = await db.agentRun.findMany({
    where: { status: "RUNNING", OR: silentSince },
    select: { id: true, executor: true },
  });

  const timedOut: string[] = [];
  const requeued: string[] = [];
  for (const { id, executor } of stale) {
    if (executor === "LOCAL_CLI" && !(await wasRequeuedBefore(db, id))) {
      if (await requeueLocalRun(db, id, silentSince)) requeued.push(id);
      continue;
    }
    // Guard on status so a run that finished between the read and the write
    // keeps its real outcome.
    const result = await db.agentRun.updateMany({
      where: { id, status: "RUNNING" },
      data: {
        status: "TIMED_OUT",
        finishedAt: now,
        error: `No heartbeat for ${Math.round(RUN_HEARTBEAT_TIMEOUT_MS / 60000)} minutes`,
      },
    });
    if (result.count === 1) {
      timedOut.push(id);
      // A lost transcript entry must not skip the finish hook, nor stop the sweep.
      await tryAppendRunEvent(db, { runId: id, kind: "status", payload: { status: "TIMED_OUT" } });
      await onRunFinished(db, id);
    }
  }

  const dispatch = await dispatchQueuedRuns(db, now, {
    queuedBefore: new Date(now.getTime() - QUEUED_RETRY_AFTER_MS),
  });

  return { timedOut, requeued, dispatch };
}

/**
 * True when the sweep already returned this run to the queue once. The run's
 * own event log is the record (the `requeued: true` status event that
 * `requeueLocalRun` writes), so no column counts the attempts.
 */
async function wasRequeuedBefore(db: PrismaClient, runId: string): Promise<boolean> {
  const event = await db.agentRunEvent.findFirst({
    where: { runId, kind: "status", payload: { path: ["requeued"], equals: true } },
    select: { id: true },
  });
  return event !== null;
}

/**
 * Return a silent local run to the queue: `RUNNING` → `QUEUED`, with the
 * claim (`claimedBy`, `startedAt`, `lastEventAt`) cleared, so the next
 * `agentRun.claim` takes it like a new run. The old runner, if it comes
 * back, is refused: its heartbeat, events and finish all need a RUNNING run.
 *
 * The write is guarded on the run still being RUNNING, still `LOCAL_CLI` and
 * still silent, so a heartbeat or a finish that landed since the read wins.
 * The run is not finished, so the finish hook does not run.
 *
 * Known limit: the next attempt starts again from the brief. Comments that
 * the first attempt posted stay on the Action.
 */
async function requeueLocalRun(
  db: PrismaClient,
  runId: string,
  silentSince: Prisma.AgentRunWhereInput[],
): Promise<boolean> {
  const result = await db.agentRun.updateMany({
    where: { id: runId, status: "RUNNING", executor: "LOCAL_CLI", OR: silentSince },
    data: { status: "QUEUED", claimedBy: null, startedAt: null, lastEventAt: null },
  });
  if (result.count !== 1) return false;
  // Best effort, so one run cannot stop the sweep. If it is lost, the run is
  // not marked as requeued, and a second silence requeues it once more
  // instead of timing it out.
  await tryAppendRunEvent(db, {
    runId,
    kind: "status",
    payload: { status: "QUEUED", requeued: true },
    // Nobody is working the run: the event must not set `lastEventAt` again.
    isHeartbeat: false,
  });
  return true;
}
