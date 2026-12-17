import type { PrismaClient } from "@prisma/client";
import { startSuccessorRun } from "~/server/services/agentRuns/enqueue";
import { reportBackgroundFailure, runAfterResponseReported } from "~/server/utils/runAfterResponse";
import { ROOM_ACTION_SOURCE_TYPE } from "./constants";
import { MENTION_COMMENT_PREFIX, mentionEventIdOf } from "./mentionComment";
import { recordRoomRunChange } from "./outbox";
import { parseRoomActionSourceId } from "./sourceId";

/**
 * When a Room run ends, or stops to ask its owner a question, the mentions its owner wrote while it worked get one
 * follow-up run (ADR-0094, V2). It wakes on the first of them, and its brief
 * reads the others. A run cancelled while it worked gets one too: the cancel
 * stopped that run, not the later question. A run cancelled in the queue does
 * not: it never started, so nothing came "after".
 *
 * Part of the finish hook and of the question path, so best-effort: it never throws. Returns the run's id.
 */
export async function startRoomFollowUpRun(db: PrismaClient, runId: string): Promise<string | null> {
  try {
    const ended = await db.agentRun.findUnique({
      where: { id: runId },
      select: {
        id: true,
        actionId: true,
        agentId: true,
        startedAt: true,
        agent: { select: { ownerId: true } },
        action: { select: { sourceType: true, sourceId: true } },
      },
    });
    if (ended?.action.sourceType !== ROOM_ACTION_SOURCE_TYPE || !ended.startedAt) return null;
    const { actionId, agentId } = ended;
    const { ownerId } = ended.agent;

    const mentions = await db.actionComment.findMany({
      where: {
        actionId,
        authorId: ownerId,
        createdAt: { gte: ended.startedAt },
        content: { startsWith: MENTION_COMMENT_PREFIX },
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, content: true },
    });
    const first = mentions[0];
    if (!first) return null;

    // A mention that came in just now may have started the next run already.
    const latest = await db.agentRun.findFirst({
      where: { actionId, agentId },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (latest?.id !== ended.id) return null;

    const run = await startSuccessorRun(db, {
      actionId,
      agentId,
      requestedById: ownerId,
      predecessorId: ended.id,
      wakeCommentId: first.id,
    });
    if (!run) return null;

    // The reactions go on the newest mention; the answer goes in the thread.
    const thread = ended.action.sourceId ? parseRoomActionSourceId(ended.action.sourceId) : null;
    const mentionEventId = mentionEventIdOf(mentions.at(-1)!.content);
    await recordRoomRunChange(db, {
      runId: run.id,
      kind: "queued",
      ...(thread && mentionEventId
        ? { place: { roomId: thread.roomId, threadRootEventId: thread.threadRootEventId, mentionEventId } }
        : {}),
    });

    if (run.executor === "MASTRA") {
      // Loaded here: the dispatcher itself imports the finish hook.
      runAfterResponseReported("matrixRoomRelay.followUpDispatch", async () => {
        const { triggerDispatch } = await import("~/server/services/agentRuns/dispatch");
        await triggerDispatch(run.id);
      });
    }
    return run.id;
  } catch (err) {
    console.error("[matrixRoomRelay] follow-up run failed:", err);
    await reportBackgroundFailure(err, "matrixRoomRelay.followUpRun", { runId });
    return null;
  }
}
