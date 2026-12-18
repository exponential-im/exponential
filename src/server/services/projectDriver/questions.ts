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
import { driProjectPath } from "~/server/services/projects/driProjects";

type Db = PrismaClient | Prisma.TransactionClient;

/** The summary and the own message show at most this many questions. */
export const MAX_QUESTIONS_SHOWN = 3;

/** Statuses of a question still waiting for the DRI. */
export const WAITING_QUESTION_STATUSES = ["OPEN", "PARK_PROPOSED"] as const;

export const questionLabel = (number: number) => `Q${number}`;

export interface OpenDriverQuestion {
  id: string;
  number: number;
  label: string;
  text: string;
  recommendation: string;
  parkProposed: boolean;
  askedAt: Date;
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
  options: { take?: number } = {},
): Promise<OpenDriverQuestion[]> {
  const rows = await db.driverQuestion.findMany({
    where: { userId, status: { in: [...WAITING_QUESTION_STATUSES] } },
    orderBy: { number: "asc" },
    ...(options.take ? { take: options.take } : {}),
    select: {
      id: true,
      number: true,
      text: true,
      recommendation: true,
      status: true,
      askedAt: true,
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
    project: { id: q.project.id, name: q.project.name },
    path: driProjectPath({ id: q.project.id, slug: q.project.slug, workspaceSlug: q.project.workspace?.slug ?? null }),
  }));
}

/** Count one showing of each question (Daily summary or own message). */
export async function recordShown(db: Db, questionIds: string[]): Promise<void> {
  if (questionIds.length === 0) return;
  await db.driverQuestion.updateMany({
    where: { id: { in: questionIds }, status: { in: [...WAITING_QUESTION_STATUSES] } },
    data: { timesShown: { increment: 1 } },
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
  const assistant = desk ? await resolveAssistantForUser(db, userId) : null;
  const run =
    desk && assistant
      ? await startDriverCheckRun(db, { actionId: desk.actionId, agentId: assistant.externalAgentId, requestedById: userId })
      : null;
  return { number: input.number, status, run };
}
