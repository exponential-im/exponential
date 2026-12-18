/**
 * The server side of the run tool `record-driver-plan` (feature "Project
 * driver", Agent PRD D5): validate a project check's plan and store it.
 *
 * - Only a run on a desk's standing Action may record a plan.
 * - Each project must be driven by that desk (`drivenProjectsWhere`).
 * - The wake-up date is between tomorrow and 30 days ahead, local to the DRI.
 * - A person gets at most 3 new questions on one local day, over all desks.
 *   Questions beyond that are dropped, lowest rank first.
 *
 * Everything is written in one transaction under a lock on the DRI's user row,
 * so two checks of one person (two workspaces) cannot both pass the question
 * limit, and question numbers are allocated without a race.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { addDays, drivenProjectsWhere, findDeskForAction, loadDriverSchedule, localDate, startOfLocalDay } from "./driven";

/** At most this many new questions for one person on one local day. */
export const MAX_QUESTIONS_PER_DAY = 3;
/** The wake-up date is at most this many days ahead. */
export const MAX_WAKE_UP_DAYS = 30;

const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export const driverPlanInput = z.object({
  projects: z
    .array(
      z.object({
        projectId: z.string().min(1),
        nextMove: z.string().min(1).max(2000),
        waitingOn: z.enum(["DRI", "MEMBER", "OUTSIDE", "ASSISTANT"]),
        waitingOnUserId: z.string().optional(),
        waitingOnText: z.string().max(200).optional(),
        wakeUpDate: dateString,
      }),
    )
    .max(20),
  questions: z
    .array(
      z.object({
        projectId: z.string().min(1),
        text: z.string().min(1).max(1000),
        recommendation: z.string().min(1).max(1000),
        rank: z.number().int().min(1),
      }),
    )
    .max(20)
    .default([]),
});
export type DriverPlanInput = z.infer<typeof driverPlanInput>;

export interface DriverPlanResult {
  projectsStored: number;
  /** The labels of the questions asked, e.g. [14, 15]. */
  questionNumbers: number[];
  questionsDropped: number;
}

function bad(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

/** Validate and store the plan of the check run on `run.actionId`. */
export async function applyDriverPlan(
  db: PrismaClient,
  run: { id: string; actionId: string },
  plan: DriverPlanInput,
  now: Date = new Date(),
): Promise<DriverPlanResult> {
  const desk = await findDeskForAction(db, run.actionId);
  if (!desk) {
    throw new TRPCError({ code: "FORBIDDEN", message: "record-driver-plan works only in a project check" });
  }
  const { tz } = await loadDriverSchedule(db, desk.userId);
  const today = localDate(now, tz);
  const earliest = addDays(today, 1);
  const latest = addDays(today, MAX_WAKE_UP_DAYS);

  const seen = new Set<string>();
  for (const p of plan.projects) {
    if (seen.has(p.projectId)) bad(`Project ${p.projectId} appears twice in the plan.`);
    seen.add(p.projectId);
    if (p.wakeUpDate < earliest || p.wakeUpDate > latest) {
      bad(`The wake-up date of project ${p.projectId} must be between ${earliest} and ${latest}.`);
    }
    if (p.waitingOn === "MEMBER" && !p.waitingOnUserId) bad("waitingOn MEMBER needs waitingOnUserId.");
    if (p.waitingOn === "OUTSIDE" && !p.waitingOnText) bad("waitingOn OUTSIDE needs waitingOnText.");
  }

  return db.$transaction(async (tx) => {
    // One person's checks run one at a time from here: the question limit and
    // the next number are read under this lock.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${desk.userId} FOR UPDATE`;

    const driven = await tx.project.findMany({
      where: drivenProjectsWhere(desk),
      select: { id: true },
    });
    const drivenIds = new Set(driven.map((p) => p.id));
    for (const p of plan.projects) {
      if (!drivenIds.has(p.projectId)) bad(`Project ${p.projectId} is not a project you drive in this workspace.`);
    }
    for (const q of plan.questions) {
      if (!drivenIds.has(q.projectId)) bad(`Project ${q.projectId} is not a project you drive in this workspace.`);
    }
    const memberIds = plan.projects.flatMap((p) => (p.waitingOn === "MEMBER" && p.waitingOnUserId ? [p.waitingOnUserId] : []));
    if (memberIds.length) {
      const members = await tx.workspaceUser.findMany({
        where: { workspaceId: desk.workspaceId, userId: { in: memberIds } },
        select: { userId: true },
      });
      const ok = new Set(members.map((m) => m.userId));
      for (const id of memberIds) if (!ok.has(id)) bad(`User ${id} is not a member of this workspace.`);
    }

    for (const p of plan.projects) {
      await tx.projectDriver.update({
        where: { projectId: p.projectId },
        data: {
          nextMove: p.nextMove,
          waitingOn: p.waitingOn,
          waitingOnUserId: p.waitingOn === "MEMBER" ? (p.waitingOnUserId ?? null) : null,
          waitingOnText: p.waitingOn === "OUTSIDE" ? (p.waitingOnText ?? null) : null,
        },
      });
      await tx.project.update({
        where: { id: p.projectId },
        data: { nextActionDate: new Date(`${p.wakeUpDate}T00:00:00.000Z`) },
      });
    }

    const askedToday = await tx.driverQuestion.count({
      where: { userId: desk.userId, askedAt: { gte: startOfLocalDay(today, tz) } },
    });
    const room = Math.max(0, MAX_QUESTIONS_PER_DAY - askedToday);
    const ranked = [...plan.questions].sort((a, b) => a.rank - b.rank);
    const kept = ranked.slice(0, room);

    const max = await tx.driverQuestion.aggregate({ where: { userId: desk.userId }, _max: { number: true } });
    let next = (max._max.number ?? 0) + 1;
    const questionNumbers: number[] = [];
    for (const q of kept) {
      await tx.driverQuestion.create({
        data: {
          userId: desk.userId,
          number: next,
          projectId: q.projectId,
          text: q.text,
          recommendation: q.recommendation,
          sourceRunId: run.id,
        } satisfies Prisma.DriverQuestionUncheckedCreateInput,
      });
      questionNumbers.push(next);
      next += 1;
    }

    return {
      projectsStored: plan.projects.length,
      questionNumbers,
      questionsDropped: plan.questions.length - kept.length,
    };
  });
}
