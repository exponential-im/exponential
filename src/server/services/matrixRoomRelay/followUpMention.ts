import type { PrismaClient } from "@prisma/client";
import { canViewAction, getActionAccess } from "~/server/services/access";
import { createActionComment } from "~/server/services/actions/comments";
import { resumeWaitingRunsOnReply, startSuccessorRun, type QueuedRun } from "~/server/services/agentRuns/enqueue";
import {
  formatMentionComment,
  MENTION_COMMENT_PREFIX,
  mentionEventIdOf,
  messagesSinceLastMention,
} from "./mentionComment";
import { recordRoomRunChange, type RoomThreadPlace } from "./outbox";
import type { RoomMessage } from "./threadContent";

export type FollowUpOutcome =
  /** The sender can no longer see the Room Action. */
  | { kind: "forbidden" }
  /** The gateway sent a mention that was already dealt with. */
  | { kind: "taken" }
  /** The Room Action never got a run: the caller queues its first. */
  | { kind: "no_run" }
  /** A live run or the one after it takes this mention. */
  | { kind: "joined" }
  | { kind: "started"; runs: QueuedRun[] };

/**
 * A further mention in a thread that has a Room Action (ADR-0094, V2): it
 * becomes one comment, as the sender, and the work goes on from the last run.
 *
 * The comment is written before the last run is read. So a run that finishes
 * at the same moment is either seen here as finished, or its finish hook sees
 * the comment; when both start the next run, the one-live-run index keeps one.
 *
 * An Action that a person already closed still gets its run: the sender asked
 * again. The Action stays closed.
 */
export async function addFollowUpMention(
  db: PrismaClient,
  input: {
    actionId: string;
    agentId: string;
    senderId: string;
    place: RoomThreadPlace;
    body: string;
    threadMessages: RoomMessage[];
  },
): Promise<FollowUpOutcome> {
  const { actionId, agentId, senderId, place } = input;
  const access = await getActionAccess(db, senderId, actionId);
  if (!access || !canViewAction(access)) return { kind: "forbidden" };

  const [comments, rows] = await Promise.all([
    db.actionComment.findMany({
      where: { actionId, authorId: senderId, content: { startsWith: MENTION_COMMENT_PREFIX } },
      select: { id: true, content: true, createdAt: true },
    }),
    db.matrixRoomOutbox.findMany({
      where: { actionId },
      distinct: ["mentionEventId"],
      select: { mentionEventId: true },
    }),
  ]);
  const known = new Set(rows.map((row) => row.mentionEventId));
  let comment: { id: string; createdAt: Date } | undefined;
  for (const earlier of comments) {
    const eventId = mentionEventIdOf(earlier.content);
    if (eventId === place.mentionEventId) comment = earlier;
    if (eventId) known.add(eventId);
  }
  // The mention that made the Room Action has an outbox row and no comment.
  if (!comment && known.has(place.mentionEventId)) return { kind: "taken" };

  comment ??= await createActionComment(db, {
    actionId,
    authorId: senderId,
    content: formatMentionComment({
      roomId: place.roomId,
      eventId: place.mentionEventId,
      body: input.body,
      newMessages: messagesSinceLastMention(input.threadMessages, known, place.mentionEventId),
    }),
  });

  const latest = await db.agentRun.findFirst({
    where: { actionId, agentId },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true, startedAt: true },
  });
  if (!latest) return { kind: "no_run" };
  if (latest.status === "QUEUED" || latest.status === "RUNNING") return { kind: "joined" };
  // A run that started after the comment read it in its brief, and has ended.
  if (latest.startedAt && latest.startedAt > comment.createdAt) return { kind: "taken" };

  let runs: QueuedRun[];
  if (latest.status === "WAITING_ON_OWNER") {
    // The mention answers the run's question, as a comment in the app does.
    runs = await resumeWaitingRunsOnReply(db, { actionId, authorId: senderId, commentId: comment.id });
  } else {
    const run = await startSuccessorRun(db, {
      actionId,
      agentId,
      requestedById: senderId,
      predecessorId: latest.id,
      wakeCommentId: comment.id,
    });
    runs = run ? [run] : [];
  }
  if (runs.length === 0) return { kind: "joined" };
  for (const { id } of runs) await recordRoomRunChange(db, { runId: id, kind: "queued", place });
  return { kind: "started", runs };
}
