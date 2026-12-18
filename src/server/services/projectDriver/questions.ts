/**
 * A project check's questions to the DRI (feature "Project driver", Agent PRD
 * D5/D6): read for the Daily summary, its own message and Waiting on me;
 * counted each time they are shown; answered by the DRI.
 *
 * A question is labelled "Q<number>", where `number` is per person and never
 * used again. An answer is applied at once: it starts a check on the desk of
 * the question's project, whose snapshot carries the answer.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";

import { startDriverCheckRun, type QueuedRun } from "~/server/services/agentRuns/enqueue";
import { resolveAssistantForUser } from "~/server/services/assistant/resolveAssistant";
import { checkDriverAllowance } from "./allowance";
import { driProjectPath } from "~/server/services/projects/driProjects";
import { NOTIFICATION_CATEGORIES } from "~/server/services/notifications/emit/constants";
import { summaryBaseUrl } from "~/server/services/notifications/emit/summarySchedule";
import {
  DRIVER_QUESTIONS_HEADING,
  DRIVER_QUESTIONS_REPLY_HINT,
  renderDriverQuestionsMessage,
} from "~/server/services/notifications/emit/dailySummary/render";

type Db = PrismaClient | Prisma.TransactionClient;

/** The summary and the own message show at most this many questions. */
export const MAX_QUESTIONS_SHOWN = 3;

/** Statuses of a question still waiting for the DRI. */
export const WAITING_QUESTION_STATUSES = ["OPEN", "PARK_PROPOSED"] as const;

/** After this many showings without an answer, the reminders stop and the next one proposes to park. */
export const MAX_REMINDERS = 3;

export const questionLabel = (number: number) => `Q${number}`;

export interface OpenDriverQuestion {
  id: string;
  number: number;
  label: string;
  text: string;
  recommendation: string;
  parkProposed: boolean;
  askedAt: Date;
  /** How many times a summary or message has shown it. */
  timesShown: number;
  /** The check that asked it. */
  sourceRunId: string | null;
  project: { id: string; name: string };
  /** App-relative project link; null without a workspace. */
  path: string | null;
}

/**
 * The person's questions still waiting for an answer, oldest label first.
 * A check numbers its questions by rank, so the oldest label is also the
 * most important of its day.
 */
export async function loadOpenQuestions(
  db: Db,
  userId: string,
  options: { take?: number; reminders?: boolean; workspaceId?: string } = {},
): Promise<OpenDriverQuestion[]> {
  // As a reminder (summary, own message): an open question, or a park
  // proposal not yet shown. After the proposal the reminders stop; Waiting on
  // me still lists the question.
  const where: Prisma.DriverQuestionWhereInput = options.reminders
    ? {
        userId,
        OR: [{ status: "OPEN" }, { status: "PARK_PROPOSED", timesShown: { lte: MAX_REMINDERS } }],
      }
    : { userId, status: { in: [...WAITING_QUESTION_STATUSES] } };
  const rows = await db.driverQuestion.findMany({
    where: options.workspaceId ? { ...where, project: { workspaceId: options.workspaceId } } : where,
    orderBy: { number: "asc" },
    ...(options.take ? { take: options.take } : {}),
    select: {
      id: true,
      number: true,
      text: true,
      recommendation: true,
      status: true,
      askedAt: true,
      timesShown: true,
      sourceRunId: true,
      project: { select: { id: true, name: true, slug: true, workspace: { select: { slug: true } } } },
    },
  });
  return (rows ?? []).map((q) => ({
    id: q.id,
    number: q.number,
    label: questionLabel(q.number),
    text: q.text,
    recommendation: q.recommendation,
    parkProposed: q.status === "PARK_PROPOSED",
    askedAt: q.askedAt,
    timesShown: q.timesShown ?? 0,
    sourceRunId: q.sourceRunId,
    project: { id: q.project.id, name: q.project.name },
    path: driProjectPath({ id: q.project.id, slug: q.project.slug, workspaceSlug: q.project.workspace?.slug ?? null }),
  }));
}

/**
 * Count one showing of each question (Daily summary or own message). A
 * question shown `MAX_REMINDERS` times without an answer becomes
 * PARK_PROPOSED: the next showing proposes to park it, and is the last.
 */
export async function recordShown(db: Db, questionIds: string[]): Promise<void> {
  if (questionIds.length === 0) return;
  await db.driverQuestion.updateMany({
    where: { id: { in: questionIds }, status: { in: [...WAITING_QUESTION_STATUSES] } },
    data: { timesShown: { increment: 1 } },
  });
  await db.driverQuestion.updateMany({
    where: { id: { in: questionIds }, status: "OPEN", timesShown: { gte: MAX_REMINDERS } },
    data: { status: "PARK_PROPOSED" },
  });
}

/**
 * The context the Matrix gateway keeps for a message with questions, so the
 * chat Assistant can apply a reply such as "Q14 yes" (as the Shutdown recap
 * does for its numbers).
 */
export function renderQuestionsAgentContext(
  questions: Array<{ label: string; projectName: string; text: string; recommendation: string; parkProposed: boolean }>,
): string | null {
  if (questions.length === 0) return null;
  return [
    "Project driver questions. A reply that starts with a label answers that question: call answer-driver-question with the label's number and the answer.",
    ...questions.map(
      (q) =>
        `${q.label} = project "${q.projectName}": ${q.text} (recommendation: ${q.recommendation}${
          q.parkProposed ? "; proposed to park, the reply 'park' parks it" : ""
        })`,
    ),
    "If a reply without a label could mean a question here or another numbered item, ask which one the person means.",
  ].join("\n");
}

export interface AnswerResult {
  number: number;
  status: "ANSWERED" | "PARKED";
  /** The check the answer started; null when one was already live (it coalesced) or none could start. */
  run: QueuedRun | null;
}

/**
 * The DRI answers question `number`. Only the question's owner, and only
 * while it waits. "park" on a question proposed for parking parks it and
 * starts nothing. Any other answer sets ANSWERED and starts a check on the
 * project's desk at once.
 */
export async function answerQuestion(
  db: PrismaClient,
  userId: string,
  input: { number: number; answer: string },
): Promise<AnswerResult> {
  const answer = input.answer.trim();
  if (!answer) throw new TRPCError({ code: "BAD_REQUEST", message: "Write an answer." });

  const question = await db.driverQuestion.findUnique({
    where: { userId_number: { userId, number: input.number } },
    select: { id: true, status: true, projectId: true, project: { select: { workspaceId: true } } },
  });
  if (!question) {
    throw new TRPCError({ code: "NOT_FOUND", message: `You have no question ${questionLabel(input.number)}.` });
  }
  const park = question.status === "PARK_PROPOSED" && /^park\b/i.test(answer);
  const status = park ? "PARKED" : "ANSWERED";

  // Guarded on the waiting statuses: a second answer (the app and Matrix at
  // once) finds nothing to update and is refused.
  const updated = await db.driverQuestion.updateMany({
    where: { id: question.id, status: { in: [...WAITING_QUESTION_STATUSES] } },
    data: { status, answer, answeredAt: new Date() },
  });
  if (updated.count !== 1) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `${questionLabel(input.number)} is already ${question.status.toLowerCase().replace("_", " ")}.`,
    });
  }
  if (park || !question.project.workspaceId) return { number: input.number, status, run: null };

  const desk = await db.projectDriverDesk.findUnique({
    where: { userId_workspaceId: { userId, workspaceId: question.project.workspaceId } },
    select: { actionId: true },
  });
  // The allowance gates this check as it gates the morning one.
  const allowed = desk
    ? await checkDriverAllowance(db, { userId, workspaceId: question.project.workspaceId })
    : false;
  const assistant = desk && allowed ? await resolveAssistantForUser(db, userId) : null;
  const run =
    desk && assistant
      ? await startDriverCheckRun(db, { actionId: desk.actionId, agentId: assistant.externalAgentId, requestedById: userId })
      : null;
  return { number: input.number, status, run };
}

/**
 * Send a project check's new questions as their own message (Agent PRD D6),
 * through the Summary row of the person's channels, with the reply context.
 * The caller decides that the Daily summary is off or already sent. One
 * message for each check: the dedupe key carries the run.
 */
export async function sendQuestionsMessage(
  db: PrismaClient,
  input: { userId: string; runId: string; localDate: string; onlyUnshown?: boolean },
): Promise<number> {
  const questions = (await loadOpenQuestions(db, input.userId, { reminders: true })).filter(
    (q) => q.sourceRunId === input.runId && (!input.onlyUnshown || q.timesShown === 0),
  );
  if (questions.length === 0) return 0;
  const baseUrl = summaryBaseUrl();
  const items = questions.slice(0, MAX_QUESTIONS_SHOWN).map((q) => ({
    id: q.id,
    label: q.label,
    projectName: q.project.name,
    text: q.text,
    recommendation: q.recommendation,
    parkProposed: q.parkProposed,
    url: q.path ? `${baseUrl}${q.path}` : null,
  }));
  const rendered = renderDriverQuestionsMessage(items);
  const agentContext = renderQuestionsAgentContext(items);
  // Lazy: the emit pipeline loads every channel (and the DB client), which the
  // summary builder and the tests that import this module do not need.
  const { emitNotification } = await import("~/server/services/notifications/emit/emitNotification");
  let created = false;
  await emitNotification({
    onCreated: async () => {
      created = true;
      await recordShown(db, items.map((q) => q.id));
    },
    category: NOTIFICATION_CATEGORIES.SUMMARY,
    actorUserId: null,
    subject: {
      userId: input.userId,
      kind: "driver_questions",
      title: DRIVER_QUESTIONS_HEADING,
      message: rendered.message,
      markdown: rendered.markdown,
      replyHint: DRIVER_QUESTIONS_REPLY_HINT,
      ...(agentContext ? { agentContext } : {}),
      periodKey: `${input.localDate}:${input.runId}`,
    },
    db,
  });
  return created ? items.length : 0;
}
