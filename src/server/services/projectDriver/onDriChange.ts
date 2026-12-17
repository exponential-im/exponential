/**
 * When a project's DRI changes, or the project moves to another workspace,
 * its driver turns off (feature "Project driver"): the driver acts for the
 * DRI who turned it on, in the workspace it was turned on in. The open
 * questions go with it. After a DRI change the new DRI is told that they can
 * turn it on.
 *
 * `project.update` is the only writer of `Project.driId` after creation
 * (checked 2026-12-17; `project.create` sets it before any driver exists). It
 * calls {@link turnDriverOff} inside its own transaction, so the change and
 * the driver going off commit together, and {@link notifyDriChanged} after.
 */

import type { Prisma, PrismaClient } from "@prisma/client";

import { lockProject } from "./toggle";
import { emitAfterResponse } from "~/server/services/notifications/emit/emitAfterResponse";
import { emitNotification } from "~/server/services/notifications/emit/emitNotification";
import { NOTIFICATION_CATEGORIES } from "~/server/services/notifications/emit/constants";

/**
 * Turn an enabled driver off and cancel its open questions, inside the
 * caller's transaction. The project-row lock is the one `enableDriver` takes,
 * so an enable in flight either finishes first (and is turned off here) or
 * sees the change. Returns whether an enabled driver was turned off.
 */
export async function turnDriverOff(
  tx: Prisma.TransactionClient,
  projectId: string,
  reason: "dri_changed" | "not_eligible",
): Promise<boolean> {
  await lockProject(tx, projectId);
  const off = await tx.projectDriver.updateMany({
    where: { projectId, enabled: true },
    data: { enabled: false, pausedReason: reason },
  });
  if (off.count === 0) return false;
  await tx.driverQuestion.updateMany({
    where: { projectId, status: { in: ["OPEN", "PARK_PROPOSED"] } },
    data: { status: "CANCELLED" },
  });
  return true;
}

/** Tell the new DRI, after the change committed, that they can turn the driver on. */
export function notifyDriChanged(
  db: PrismaClient,
  input: { projectId: string; previousDriId: string | null; newDriId: string | null },
): void {
  if (!input.newDriId) return;
  const recipientUserId = input.newDriId;
  // Fixed once per change, so a retried emit dedupes on the same key.
  const changedAt = new Date().toISOString();
  emitAfterResponse(
    "projectDriver.driChangedNotification",
    () =>
      emitNotification({
        db,
        actorUserId: null,
        category: NOTIFICATION_CATEGORIES.PROJECT_DRIVER,
        subject: {
          projectId: input.projectId,
          recipientUserId,
          reason: "dri_changed",
          previousDriId: input.previousDriId,
          changedAt,
        },
      }),
    { projectId: input.projectId },
  );
}
