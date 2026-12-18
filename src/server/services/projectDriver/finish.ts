/**
 * What happens when a project check ends (feature "Project driver", Agent PRD
 * D3): called from `onRunFinished` for a run on a desk's standing Action.
 */

import type { PrismaClient } from "@prisma/client";

import { dailySummarySentAt } from "~/server/services/notifications/emit/summarySchedule";
import { NOTIFICATION_CATEGORIES } from "~/server/services/notifications/emit/constants";
import { drivenProjectsWhere, loadDriverSchedule, localDate, startOfLocalDay } from "./driven";
import { sendQuestionsMessage } from "./questions";
import { startDriverCheckRun } from "~/server/services/agentRuns/enqueue";

/** After this many working days in a row with a failed check, the DRI is told. */
export const FAILED_DAYS_NOTICE = 3;

/**
 * - SUCCEEDED: stamp `lastCheckedAt` on the desk's driven projects and reset
 *   the failure count. If the check asked questions and the Daily summary is
 *   off, or was already sent today, send them as their own message;
 *   otherwise the summary shows them.
 * - FAILED or TIMED_OUT: the first failure of the day's check starts one
 *   more check at once (not on the next tick, which may be past the window).
 *   The second ends the day as failed; after `FAILED_DAYS_NOTICE` such days
 *   in a row the DRI is told.
 */
export async function onDriverCheckFinished(
  db: PrismaClient,
  run: { id: string; status: string; actionId: string; finishedAt: Date | null; startedAt?: Date | null; agent: { id: string } },
  now: Date = new Date(),
): Promise<void> {
  const desk = await db.projectDriverDesk.findUnique({ where: { actionId: run.actionId } });
  if (!desk) return;
  if (run.status === "FAILED" || run.status === "TIMED_OUT") {
    await onCheckFailed(db, desk, run.agent.id, now);
    return;
  }
  if (run.status === "SUCCEEDED") {
    if (desk.failedDays > 0) {
      await db.projectDriverDesk.update({ where: { id: desk.id }, data: { failedDays: 0 } });
    }
    await db.projectDriver.updateMany({
      where: { project: drivenProjectsWhere(desk) },
      // The snapshot was read at the start: an answer that came in while the
      // check ran must still reach the next check.
      data: { lastCheckedAt: run.startedAt ?? run.finishedAt ?? now },
    });
    // An answer that came in after the snapshot was read coalesced with this
    // run, so no check has read it yet: start the follow-up it asked for.
    if (run.startedAt) {
      const lateAnswers = await db.driverQuestion.count({
        where: {
          project: drivenProjectsWhere(desk),
          status: { in: ["ANSWERED", "PARKED"] },
          answeredAt: { gte: run.startedAt },
        },
      });
      if (lateAnswers > 0) {
        await startDriverCheckRun(db, { actionId: desk.actionId, agentId: run.agent.id, requestedById: desk.userId });
      }
    }
    // Not shown yet: the summary counts a showing for each question it
    // carries, so a summary that left one out (its limit, or it was built
    // before the check) leaves it at zero.
    const unshown = await db.driverQuestion.count({
      where: { sourceRunId: run.id, status: { in: ["OPEN", "PARK_PROPOSED"] }, timesShown: 0 },
    });
    if (unshown > 0) {
      const schedule = await loadDriverSchedule(db, desk.userId);
      // A summary still to come shows them.
      const summaryToCome =
        schedule.dailySummaryOn && (await dailySummarySentAt(db, desk.userId, now, schedule.tz)) === null;
      if (!summaryToCome) {
        await sendQuestionsMessage(db, {
          userId: desk.userId,
          runId: run.id,
          localDate: localDate(now, schedule.tz),
          onlyUnshown: true,
        });
      }
    }
  }
}

async function onCheckFailed(
  db: PrismaClient,
  desk: { id: string; userId: string; workspaceId: string; actionId: string; lastCheckDate: string | null },
  agentId: string,
  now: Date,
): Promise<void> {
  const { tz } = await loadDriverSchedule(db, desk.userId);
  const today = localDate(now, tz);
  // Only a failure on a day whose scheduled check ran counts: a check an
  // answer started on another day is not retried.
  if (desk.lastCheckDate !== today) return;
  // A check that finished with success today (by finish time: a run can
  // start before midnight) means the day's check ran: a later failure
  // (a check an answer started) neither retries nor counts as a failed day.
  const succeededToday = await db.agentRun.count({
    where: { actionId: desk.actionId, status: "SUCCEEDED", finishedAt: { gte: startOfLocalDay(today, tz) } },
  });
  if (succeededToday > 0) return;
  const failedToday = await db.agentRun.count({
    where: {
      actionId: desk.actionId,
      status: { in: ["FAILED", "TIMED_OUT"] },
      createdAt: { gte: startOfLocalDay(today, tz) },
    },
  });
  if (failedToday <= 1) {
    // One more try today. Coalesces with a check that is already live.
    await startDriverCheckRun(db, { actionId: desk.actionId, agentId, requestedById: desk.userId });
    return;
  }
  if (failedToday > 2) return; // the day was already counted
  const updated = await db.projectDriverDesk.update({
    where: { id: desk.id },
    data: { failedDays: { increment: 1 } },
    select: { failedDays: true },
  });
  if (updated.failedDays === FAILED_DAYS_NOTICE) {
    const { emitNotification } = await import("~/server/services/notifications/emit/emitNotification");
    await emitNotification({
      db,
      actorUserId: null,
      category: NOTIFICATION_CATEGORIES.PROJECT_DRIVER,
      subject: { workspaceId: desk.workspaceId, recipientUserId: desk.userId, reason: "check_failed", eventKey: today },
    });
  }
}
