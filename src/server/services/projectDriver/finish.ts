/**
 * What happens when a project check ends (feature "Project driver", Agent PRD
 * D3): called from `onRunFinished` for a run on a desk's standing Action.
 */

import type { PrismaClient } from "@prisma/client";

import { isDailySummarySent } from "~/server/services/notifications/emit/summarySchedule";
import { drivenProjectsWhere, loadDriverSchedule, localDate } from "./driven";
import { sendQuestionsMessage } from "./questions";

/**
 * - SUCCEEDED: stamp `lastCheckedAt` on the desk's driven projects. If the
 *   check asked questions and the Daily summary is off, or was already sent
 *   today, send them as their own message; otherwise the summary shows them.
 */
export async function onDriverCheckFinished(
  db: PrismaClient,
  run: { id: string; status: string; actionId: string; finishedAt: Date | null },
  now: Date = new Date(),
): Promise<void> {
  const desk = await db.projectDriverDesk.findUnique({ where: { actionId: run.actionId } });
  if (!desk) return;
  if (run.status === "SUCCEEDED") {
    await db.projectDriver.updateMany({
      where: { project: drivenProjectsWhere(desk) },
      data: { lastCheckedAt: run.finishedAt ?? now },
    });
    const asked = await db.driverQuestion.count({
      where: { sourceRunId: run.id, status: { in: ["OPEN", "PARK_PROPOSED"] } },
    });
    if (asked > 0) {
      const schedule = await loadDriverSchedule(db, desk.userId);
      const summaryWillShow =
        schedule.dailySummaryOn && !(await isDailySummarySent(db, desk.userId, now, schedule.tz));
      if (!summaryWillShow) {
        await sendQuestionsMessage(db, { userId: desk.userId, runId: run.id, localDate: localDate(now, schedule.tz) });
      }
    }
  }
}
