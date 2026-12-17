import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { createAction } from "~/server/services/actions/createAction";
import { enqueueAgentRunsForAssignees } from "~/server/services/agentRuns/enqueue";
import { resolveAssistantForUser } from "~/server/services/assistant/resolveAssistant";
import { MATRIX_CHANNEL_PROVIDER } from "~/server/services/matrix/constants";
import { SHARED_MATRIX_INTEGRATION_WHERE } from "~/server/utils/matrixGatewayIntegration";
import { ASSISTANT_LINK_KIND, ROOM_ACTION_SOURCE, ROOM_ACTION_SOURCE_TYPE } from "./constants";
import { recordRoomRunChange, roomActionUrl } from "./outbox";
import { roomActionSourceId } from "./sourceId";
import { formatThreadContent, newContentMarker, roomMessageSchema, threadWithMention } from "./threadContent";

const MXID = z.string().regex(/^@[^:\s]+:\S+$/, "a full Matrix user ID");
const EVENT_ID = z.string().regex(/^\$\S+$/, "a Matrix event ID");

/** What the gateway sends for one `@zoe` mention in a room. */
export const roomMentionSchema = z.object({
  roomId: z.string().regex(/^!\S+:\S+$/, "a Matrix room ID"),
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

/**
 * What became of one mention. The gateway answers in the thread for every
 * status but `queued` (the reactions show that one).
 */
export type RoomMentionResult =
  | { status: "not_linked" }
  | { status: "unpaired" }
  | { status: "no_assistant" }
  | { status: "already_open"; actionId: string; actionUrl: string }
  | { status: "queued"; actionId: string; actionUrl: string; runIds: string[]; dispatchHosted: boolean };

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
    select: { id: true, ...SLUG_SELECT },
  });
  return action ? { actionId: action.id, actionUrl: roomActionUrl({ actionId: action.id, action }) } : null;
}

/** The Room Action's name: the question without the mention, on one line. */
export function roomActionName(body: string): string {
  const firstLine = body
    .replace(/^\s*@zoe(:\S+)?[:,]?\s*/i, "")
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
 * The caller kicks the hosted dispatcher when `dispatchHosted` is true.
 */
export async function acceptRoomMention(db: PrismaClient, mention: RoomMention): Promise<RoomMentionResult> {
  const link = await findAssistantLink(db, mention.roomId);
  if (!link) return { status: "not_linked" };

  const senderId = await findPairedUserId(db, mention.senderMxid);
  if (!senderId) return { status: "unpaired" };

  const assistant = await resolveAssistantForUser(db, senderId);
  if (!assistant) return { status: "no_assistant" };
  const principal = await db.externalAgent.findUniqueOrThrow({
    where: { id: assistant.externalAgentId },
    select: { shadowUserId: true },
  });

  const threadRootEventId = mention.threadRootEventId ?? mention.eventId;
  const sourceId = roomActionSourceId({ roomId: mention.roomId, threadRootEventId, assistantId: assistant.id });

  const existing = await findRoomAction(db, sourceId);
  if (existing) return { status: "already_open", ...existing };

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
    // Two mentions at once: the partial unique index lets one Room Action in.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await findRoomAction(db, sourceId);
      if (winner) return { status: "already_open", ...winner };
    }
    throw err;
  }

  const runs = await enqueueAgentRunsForAssignees(db, {
    actionId,
    userIds: [principal.shadowUserId],
    requestedById: senderId,
  });
  const place = { roomId: mention.roomId, threadRootEventId, mentionEventId: mention.eventId };
  for (const run of runs) {
    await recordRoomRunChange(db, { runId: run.id, kind: "queued", place });
  }

  const action = await db.action.findUniqueOrThrow({
    where: { id: actionId },
    select: SLUG_SELECT,
  });
  return {
    status: "queued",
    actionId,
    actionUrl: roomActionUrl({ actionId, action }),
    runIds: runs.map((r) => r.id),
    dispatchHosted: runs.some((r) => r.executor === "MASTRA"),
  };
}
