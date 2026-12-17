import { Prisma, type PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createAction } from "~/server/services/actions/createAction";
import { enqueueAgentRunsForAssignees } from "~/server/services/agentRuns/enqueue";
import { ensureAssistantForUser } from "~/server/services/assistant/ensureAssistant";
import { MATRIX_CHANNEL_PROVIDER, MATRIX_ROOM_ID_PATTERN } from "~/server/services/matrix/constants";
import { SHARED_MATRIX_INTEGRATION_WHERE } from "~/server/utils/matrixGatewayIntegration";
import { ASSISTANT_LINK_KIND, ROOM_ACTION_SOURCE, ROOM_ACTION_SOURCE_TYPE } from "./constants";
import { addFollowUpMention } from "./followUpMention";
import { stripBotMention } from "./mentionComment";
import { recordRoomRunChange, roomActionUrl } from "./outbox";
import { roomActionSourceId } from "./sourceId";
import { formatThreadContent, newContentMarker, roomMessageSchema, threadWithMention } from "./threadContent";

const MXID = z.string().regex(/^@[^:\s]+:\S+$/, "a full Matrix user ID");
const EVENT_ID = z.string().regex(/^\$\S+$/, "a Matrix event ID");

/** What the gateway sends for one `@zoe` mention in a room. */
export const roomMentionSchema = z.object({
  roomId: z.string().regex(MATRIX_ROOM_ID_PATTERN, "a Matrix room ID"),
  /** The mention's own event. */
  eventId: EVENT_ID,
  /** The root of the thread the mention is in; absent when the mention starts the thread. */
  threadRootEventId: EVENT_ID.nullish(),
  senderMxid: MXID,
  senderName: z.string().max(200).nullish(),
  /** The mention's text, as sent. */
  body: z.string().min(1).max(20_000),
  /** When the mention was sent (ms since the epoch). */
  sentAt: z.number().int().nonnegative().nullish(),
  /** The thread's earlier messages, oldest first, as the gateway read them. */
  threadMessages: z.array(roomMessageSchema).max(200).default([]),
});
export type RoomMention = z.input<typeof roomMentionSchema>;

/** Why a paired sender's mention made no Room Action. */
export type RoomMentionRefusal = "assistant_not_member" | "forbidden" | "no_assistant";

/**
 * What became of one mention. The gateway answers in the thread for every
 * status but `queued` and `joined` (the reactions show those): `unpaired`
 * with its pairing instructions, `refused` with `message`, once per thread.
 * `joined`: the mention is saved, and a run that is already there, or the one
 * after it, takes it. The gateway puts `reaction` on the mention.
 */
export type RoomMentionResult =
  | { status: "not_linked" }
  | { status: "unpaired" }
  | { status: "refused"; reason: RoomMentionRefusal; message: string }
  | { status: "already_open"; actionId: string; actionUrl: string }
  | { status: "joined"; actionId: string; actionUrl: string; reaction?: typeof WAITING_REACTION }
  | { status: "queued"; actionId: string; actionUrl: string; runIds: string[]; dispatchHosted: boolean };

/** "I have this, and it waits": what the gateway shows for a queued run too. */
const WAITING_REACTION = "⏳";

/** The active Assistant link of a room: the relay works there only while one exists. */
export async function findAssistantLink(db: PrismaClient, roomId: string) {
  return db.channelLink.findFirst({
    where: {
      provider: MATRIX_CHANNEL_PROVIDER,
      externalId: roomId,
      direction: "inbound",
      kind: ASSISTANT_LINK_KIND,
      isActive: true,
    },
    select: { id: true, workspaceId: true, projectId: true, displayName: true },
  });
}

/** The Exponential user a Matrix account paired with (Gateway pairing, ADR-0043), or null. */
async function findPairedUserId(db: PrismaClient, mxid: string): Promise<string | null> {
  const mapping = await db.integrationUserMapping.findFirst({
    where: { externalUserId: mxid, integration: SHARED_MATRIX_INTEGRATION_WHERE },
    select: { userId: true },
  });
  return mapping?.userId ?? null;
}

const SLUG_SELECT = {
  workspace: { select: { slug: true } },
  project: { select: { workspace: { select: { slug: true } } } },
} as const;

/** The thread's Room Action for this Assistant, with its link, or null. */
async function findRoomAction(db: PrismaClient, sourceId: string) {
  const action = await db.action.findFirst({
    where: { sourceType: ROOM_ACTION_SOURCE_TYPE, sourceId },
    select: { id: true, _count: { select: { agentRuns: true } }, ...SLUG_SELECT },
  });
  if (!action) return null;
  return {
    open: { actionId: action.id, actionUrl: roomActionUrl({ actionId: action.id, action }) },
    hasRun: action._count.agentRuns > 0,
  };
}

/**
 * The refusals `createAction` raises, worded for the room: the sender may not
 * add Actions to the link's scope (FORBIDDEN), or the Assistant may not be
 * assigned there (the project is closed to it: NOT_FOUND "Assignee …").
 */
function refusalFor(
  err: unknown,
  names: { assistantName: string; scopeName: string },
): Extract<RoomMentionResult, { status: "refused" }> | null {
  if (!(err instanceof TRPCError)) return null;
  if (err.code === "FORBIDDEN") {
    return {
      status: "refused",
      reason: "forbidden",
      message:
        `You cannot add Actions where this room saves its threads ("${names.scopeName}"), so I cannot take your ` +
        "question. Ask an admin there for access.",
    };
  }
  if (err.code === "NOT_FOUND" && err.message.startsWith("Assignee not found")) {
    return {
      status: "refused",
      reason: "assistant_not_member",
      message:
        `Your Assistant ${names.assistantName} cannot be assigned where this room saves its threads. ` +
        "Add it to that project, then ask again.",
    };
  }
  return null;
}

/** The Room Action's name: the question without the mention, on one line. */
export function roomActionName(body: string): string {
  const firstLine = stripBotMention(body)
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const text = firstLine ?? "Question from a Matrix room";
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

/**
 * Accept one `@zoe` mention from a Matrix room (ADR-0094, V1). In order:
 * the room must have an active Assistant link; the sender must have paired
 * their Matrix account; the mention goes to the sender's own Assistant and to
 * no other. Then one Room Action per (thread, Assistant): created as the
 * sender, in the link's workspace and project, assigned to the Assistant, so
 * the ordinary assignment path queues the run. Each queued run gets its first
 * Room outbox row, which places every later row in the thread.
 *
 * A further mention in a thread that has a Room Action is a follow-up (V2):
 * see `addFollowUpMention`.
 *
 * The caller kicks the hosted dispatcher when `dispatchHosted` is true.
 */
export async function acceptRoomMention(db: PrismaClient, mention: RoomMention): Promise<RoomMentionResult> {
  const link = await findAssistantLink(db, mention.roomId);
  if (!link) return { status: "not_linked" };

  const senderId = await findPairedUserId(db, mention.senderMxid);
  if (!senderId) return { status: "unpaired" };

  // A sender with no Assistant yet gets one, as chat does (ADR-0072).
  let assistant: Awaited<ReturnType<typeof ensureAssistantForUser>>["assistant"];
  try {
    ({ assistant } = await ensureAssistantForUser(db, senderId));
  } catch (err) {
    if (err instanceof TRPCError) return { status: "refused", reason: "no_assistant", message: err.message };
    throw err;
  }
  const principal = await db.externalAgent.findUniqueOrThrow({
    where: { id: assistant.externalAgentId },
    select: { shadowUserId: true },
  });

  // The Assistant works only where it is a member (ADR-0072): no Room Action
  // it could not be assigned.
  const workspace = await db.workspace.findUnique({
    where: { id: link.workspaceId },
    select: { name: true, members: { where: { userId: principal.shadowUserId }, select: { userId: true } } },
  });
  if (!workspace?.members.length) {
    return {
      status: "refused",
      reason: "assistant_not_member",
      message:
        `Your Assistant ${assistant.name} is not a member of the workspace "${workspace?.name ?? "this room uses"}", ` +
        "where this room saves its threads. Add it in that workspace's members settings, then ask again.",
    };
  }

  const threadRootEventId = mention.threadRootEventId ?? mention.eventId;
  const sourceId = roomActionSourceId({
    roomId: mention.roomId,
    threadRootEventId,
    assistantId: assistant.id,
    scopeId: link.projectId ?? link.workspaceId,
  });

  const place = { roomId: mention.roomId, threadRootEventId, mentionEventId: mention.eventId };
  const queueRun = async (actionId: string) => {
    const runs = await enqueueAgentRunsForAssignees(db, {
      actionId,
      userIds: [principal.shadowUserId],
      requestedById: senderId,
    });
    for (const run of runs) {
      await recordRoomRunChange(db, { runId: run.id, kind: "queued", place });
    }
    return { runIds: runs.map((r) => r.id), dispatchHosted: runs.some((r) => r.executor === "MASTRA") };
  };

  // A further mention in the thread of a Room Action (V2).
  const followUp = async (open: { actionId: string; actionUrl: string }): Promise<RoomMentionResult> => {
    const outcome = await addFollowUpMention(db, {
      actionId: open.actionId,
      agentId: assistant.externalAgentId,
      senderId,
      place,
      body: mention.body,
      threadMessages: mention.threadMessages ?? [],
    });
    switch (outcome.kind) {
      case "forbidden":
        return {
          status: "refused",
          reason: "forbidden",
          message: "You can no longer see the Action where this thread is saved, so I cannot take your question.",
        };
      case "taken":
        return { status: "joined", ...open };
      case "joined":
        return { status: "joined", ...open, reaction: WAITING_REACTION };
      case "started":
        return {
          status: "queued",
          ...open,
          runIds: outcome.runs.map((r) => r.id),
          dispatchHosted: outcome.runs.some((r) => r.executor === "MASTRA"),
        };
      case "no_run": {
        const first = await queueRun(open.actionId);
        return first.runIds.length ? { status: "queued", ...open, ...first } : { status: "already_open", ...open };
      }
    }
  };
  // The mention that starts a thread can only come back as a repeat of itself.
  const startsThread = threadRootEventId === mention.eventId;

  const existing = await findRoomAction(db, sourceId);
  if (existing && !startsThread) return followUp(existing.open);
  if (existing) {
    // An earlier mention made the Room Action and failed before its run was
    // queued: the gateway's retry queues it here, or nothing ever would.
    const repaired = existing.hasRun ? null : await queueRun(existing.open.actionId);
    if (repaired?.runIds.length) return { status: "queued", ...existing.open, ...repaired };
    return { status: "already_open", ...existing.open };
  }

  let actionId: string;
  try {
    const created = await createAction(
      { db, actor: { userId: senderId, isAdmin: false, tokenType: "matrix-gateway" } },
      {
        name: roomActionName(mention.body),
        description: formatThreadContent(
          threadWithMention(mention.threadMessages ?? [], {
            eventId: mention.eventId,
            senderMxid: mention.senderMxid,
            senderName: mention.senderName,
            body: mention.body,
            sentAt: mention.sentAt,
          }),
          newContentMarker(),
        ),
        workspaceId: link.workspaceId,
        ...(link.projectId ? { projectId: link.projectId } : {}),
        assigneeIds: [principal.shadowUserId],
        source: ROOM_ACTION_SOURCE,
        sourceType: ROOM_ACTION_SOURCE_TYPE,
        sourceId,
      },
    );
    actionId = created.id;
  } catch (err) {
    const refusal = refusalFor(err, { assistantName: assistant.name, scopeName: workspace.name });
    if (refusal) return refusal;
    // Two mentions at once: the partial unique index lets one Room Action in.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await findRoomAction(db, sourceId);
      if (winner) return startsThread ? { status: "already_open", ...winner.open } : followUp(winner.open);
    }
    throw err;
  }

  const queued = await queueRun(actionId);
  const action = await db.action.findUniqueOrThrow({
    where: { id: actionId },
    select: SLUG_SELECT,
  });
  return {
    status: "queued",
    actionId,
    actionUrl: roomActionUrl({ actionId, action }),
    ...queued,
  };
}
