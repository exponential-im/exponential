/**
 * What happens when a project check ends (feature "Project driver", Agent PRD
 * D3): called from `onRunFinished` for a run on a desk's standing Action.
 */

import type { PrismaClient } from "@prisma/client";

import { drivenProjectsWhere } from "./driven";

export async function onDriverCheckFinished(
  db: PrismaClient,
  run: { id: string; status: string; actionId: string; finishedAt: Date | null },
): Promise<void> {
  const desk = await db.projectDriverDesk.findUnique({ where: { actionId: run.actionId } });
  if (!desk) return;
  if (run.status === "SUCCEEDED") {
    await db.projectDriver.updateMany({
      where: { project: drivenProjectsWhere(desk) },
      data: { lastCheckedAt: run.finishedAt ?? new Date() },
    });
  }
}
