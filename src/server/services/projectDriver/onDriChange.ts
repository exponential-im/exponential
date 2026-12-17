/**
 * When a project's DRI changes, its driver turns off (feature "Project
 * driver"): the driver acts for the DRI who turned it on, never for the next
 * one without their say. The open questions go with it, and the new DRI is
 * told that they can turn it on.
 *
 * `project.update` is the only writer of `Project.driId` after creation
 * (checked 2026-12-17; `project.create` sets it before any driver exists).
 */

import type { PrismaClient } from "@prisma/client";

import { lockProject } from "./toggle";
import { emitAfterResponse } from "~/server/services/notifications/emit/emitAfterResponse";
import { emitNotification } from "~/server/services/notifications/emit/emitNotification";
import { NOTIFICATION_CATEGORIES } from "~/server/services/notifications/emit/constants";

/** Returns whether an enabled driver was turned off. */
export async function onDriChange(
  db: PrismaClient,
  input: { projectId: string; previousDriId: string | null; newDriId: string | null },
): Promise<boolean> {
  if (input.previousDriId === input.newDriId) return false;
  const turnedOff = await db.$transaction(async (tx) => {
    // Same lock as `enableDriver`, so an enable by the previous DRI that is in
    // flight either finishes first (and is turned off here) or sees the new DRI.
    await lockProject(tx, input.projectId);
    const off = await tx.projectDriver.updateMany({
      where: { projectId: input.projectId, enabled: true },
      data: { enabled: false, pausedReason: "dri_changed" },
    });
    if (off.count === 0) return false;
    await tx.driverQuestion.updateMany({
      where: { projectId: input.projectId, status: { in: ["OPEN", "PARK_PROPOSED"] } },
      data: { status: "CANCELLED" },
    });
    return true;
  });
  if (turnedOff && input.newDriId) {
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
  return turnedOff;
}

/**
 * When a project moves to another workspace, its driver turns off: the desk
 * and its standing Action stay in the old workspace, and the Assistant may not
 * have joined the new one. The DRI can turn it on again in the new workspace,
 * which re-checks that rule.
 */
export async function onProjectWorkspaceMove(db: PrismaClient, projectId: string): Promise<boolean> {
  return db.$transaction(async (tx) => {
    await lockProject(tx, projectId);
    const off = await tx.projectDriver.updateMany({
      where: { projectId, enabled: true },
      data: { enabled: false, pausedReason: "not_eligible" },
    });
    if (off.count === 0) return false;
    await tx.driverQuestion.updateMany({
      where: { projectId, status: { in: ["OPEN", "PARK_PROPOSED"] } },
      data: { status: "CANCELLED" },
    });
    return true;
  });
}
