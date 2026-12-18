/**
 * The project driver and the workspace's Assistant allowance (feature
 * "Project driver", Agent PRD D4). A check runs on the desk's standing
 * Action, which is in the desk's workspace, so the dispatcher meters its
 * model use against that workspace (`recordTurnUsage`, source AGENT_RUN).
 *
 * Before a check starts, the allowance is asked. When it refuses, the desk's
 * drivers get `pausedReason = "allowance"` and the DRI is told once; when it
 * allows again, the pause is lifted.
 */

import type { PrismaClient } from "@prisma/client";

import { decideAssistantAccess, getEntitlements } from "~/server/services/billing/entitlements";
import { NOTIFICATION_CATEGORIES } from "~/server/services/notifications/emit/constants";
import { drivenProjectsWhere } from "./driven";

export const ALLOWANCE_PAUSE_REASON = "allowance";

/** True when the desk may start a check now. Pauses or resumes its drivers as a side effect. */
export async function checkDriverAllowance(
  db: PrismaClient,
  desk: { userId: string; workspaceId: string },
  now: Date = new Date(),
): Promise<boolean> {
  const entitlements = await getEntitlements(db, desk.workspaceId, { now });
  const access = decideAssistantAccess(entitlements, "agentRun");
  const drivers = { project: drivenProjectsWhere(desk) };

  if (access.allow) {
    await db.projectDriver.updateMany({
      where: { ...drivers, pausedReason: ALLOWANCE_PAUSE_REASON },
      data: { pausedReason: null },
    });
    return true;
  }

  // Only the transition to paused tells the DRI: later ticks find nothing to update.
  const paused = await db.projectDriver.updateMany({
    where: { ...drivers, pausedReason: null },
    data: { pausedReason: ALLOWANCE_PAUSE_REASON },
  });
  if (paused.count > 0) {
    const { emitNotification } = await import("~/server/services/notifications/emit/emitNotification");
    await emitNotification({
      db,
      actorUserId: null,
      category: NOTIFICATION_CATEGORIES.PROJECT_DRIVER,
      subject: {
        workspaceId: desk.workspaceId,
        recipientUserId: desk.userId,
        reason: "allowance",
        eventKey: now.toISOString(),
      },
    });
  }
  return false;
}
