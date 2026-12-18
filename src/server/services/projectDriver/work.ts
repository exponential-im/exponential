/**
 * The server side of the run tool `start-driver-work` (feature "Project
 * driver", Agent PRD D5): a project check starts one piece of work in a
 * driven project, as an Action assigned to the Assistant with a run of its own.
 *
 * Limits, all checked under the project's row lock and in the transaction
 * that writes the work (lessons of #1111's review):
 *
 * - only on a run on a desk's standing Action, for a project that desk drives;
 * - an existing Action must be in that project, open, and assigned to nobody
 *   or only to the DRI: the Assistant joins it and the DRI stays;
 * - at most one piece of driver work started in the project on one local day;
 * - no new work while two of the project's finished results are not reviewed.
 *
 * The work run uses the Assistant's own executor (it may run locally), and
 * its requester is the DRI, so the result goes to their Delegated tab.
 */

import type { PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { enqueueAgentRunsForAssignees, type QueuedRun } from "~/server/services/agentRuns/enqueue";
import { drivenProjectsWhere, findDeskForAction, loadDriverSchedule, localDate, startOfLocalDay } from "./driven";
import { lockProject } from "./toggle";

/** At most this many pieces of driver work started in one project on one local day. */
export const MAX_WORK_PER_PROJECT_PER_DAY = 1;
/** No new work while this many finished results in the project are not reviewed. */
export const MAX_UNREVIEWED_RESULTS = 2;

export const driverWorkInput = z
  .object({
    projectId: z.string().min(1),
    actionId: z.string().min(1).optional(),
    title: z.string().min(1).max(300).optional(),
    description: z.string().max(10000).optional(),
  })
  .refine((v) => Boolean(v.actionId) || Boolean(v.title), {
    message: "Give actionId for an existing Action, or title for a new one.",
  });
export type DriverWorkInput = z.infer<typeof driverWorkInput>;

export interface DriverWorkResult {
  actionId: string;
  created: boolean;
  run: QueuedRun;
}

function refuse(message: string): never {
  throw new TRPCError({ code: "PRECONDITION_FAILED", message });
}

export async function startDriverWork(
  db: PrismaClient,
  run: { id: string; actionId: string; agent: { id: string; shadowUserId: string } },
  input: DriverWorkInput,
  now: Date = new Date(),
): Promise<DriverWorkResult> {
  const desk = await findDeskForAction(db, run.actionId);
  if (!desk) {
    throw new TRPCError({ code: "FORBIDDEN", message: "start-driver-work works only in a project check" });
  }
  const { tz } = await loadDriverSchedule(db, desk.userId);
  const dayStart = startOfLocalDay(localDate(now, tz), tz);
  const assistantUserId = run.agent.shadowUserId;

  return db.$transaction(async (tx) => {
    await lockProject(tx, input.projectId);

    const project = await tx.project.findFirst({
      where: { id: input.projectId, ...drivenProjectsWhere(desk) },
      select: { id: true, workspaceId: true },
    });
    if (!project) refuse(`Project ${input.projectId} is not a project you drive in this workspace.`);

    const startedToday = await tx.projectDriverWork.count({
      where: { projectId: project.id, startedAt: { gte: dayStart } },
    });
    if (startedToday >= MAX_WORK_PER_PROJECT_PER_DAY) {
      refuse("You already started work in this project today. Record it in the next move instead.");
    }

    const workRuns = await tx.projectDriverWork.findMany({
      where: { projectId: project.id, runId: { not: null } },
      select: { runId: true },
    });
    const runIds = workRuns.map((w) => w.runId).filter((id): id is string => Boolean(id));
    const unreviewed = runIds.length
      ? await tx.agentRun.count({ where: { id: { in: runIds }, status: "SUCCEEDED", reviewedAt: null } })
      : 0;
    if (unreviewed >= MAX_UNREVIEWED_RESULTS) {
      refuse(
        `${unreviewed} of your results in this project are not reviewed yet. Start no new work; ask the DRI to review them.`,
      );
    }

    let actionId: string;
    let created = false;
    if (input.actionId) {
      const action = await tx.action.findUnique({
        where: { id: input.actionId },
        select: { projectId: true, status: true, assignees: { select: { userId: true } } },
      });
      if (action?.projectId !== project.id) refuse("That Action is not in this project.");
      if (action.status !== "ACTIVE") refuse("That Action is closed.");
      const others = action.assignees.filter((a) => a.userId !== desk.userId && a.userId !== assistantUserId);
      if (others.length > 0) {
        refuse("That Action is assigned to someone other than the DRI. Leave it to them.");
      }
      actionId = input.actionId;
    } else {
      const action = await tx.action.create({
        data: {
          name: input.title!,
          description: input.description ?? null,
          projectId: project.id,
          workspaceId: project.workspaceId,
          createdById: assistantUserId,
          isAutoScheduled: false,
        },
        select: { id: true },
      });
      actionId = action.id;
      created = true;
    }

    // Join as a helper: the DRI, if assigned, stays.
    await tx.actionAssignee.createMany({
      data: [{ actionId, userId: assistantUserId }],
      skipDuplicates: true,
    });
    const [workRun] = await enqueueAgentRunsForAssignees(tx, {
      actionId,
      userIds: [assistantUserId],
      requestedById: desk.userId,
    });
    if (!workRun) {
      refuse("No run could start on that Action: it is parked in the backlog, or you are already working on it.");
    }
    await tx.projectDriverWork.create({
      data: { projectId: project.id, actionId, runId: workRun.id },
    });
    return { actionId, created, run: workRun };
  });
}
