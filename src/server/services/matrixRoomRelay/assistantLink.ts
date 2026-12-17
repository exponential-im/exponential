import { TRPCError } from "@trpc/server";
import type { PrismaClient } from "@prisma/client";
import { INBOUND } from "~/server/services/channelLinkService";
import { MATRIX_CHANNEL_PROVIDER } from "~/server/services/matrix/constants";
import { ASSISTANT_LINK_KIND } from "./constants";

/**
 * Assistant links (Matrix room relay, ADR-0094): an inbound `ChannelLink`
 * with `kind: "assistant"` turns the relay on for one room and names where
 * its threads are saved. A room has at most one (the row's unique key), and
 * a scope (a workspace, or a project in it) shows one room at a time.
 *
 * Turning a link off keeps the row and every Room Action made through it.
 * The caller checks who may change a scope (`assertCanBind`).
 */

const ASSISTANT_LINK_WHERE = {
  provider: MATRIX_CHANNEL_PROVIDER,
  direction: INBOUND,
  kind: ASSISTANT_LINK_KIND,
} as const;

export interface AssistantLinkScope {
  workspaceId: string;
  projectId: string | null;
}

/** The active Assistant link of a scope, or null. */
export async function getAssistantLink(db: PrismaClient, scope: AssistantLinkScope) {
  const link = await db.channelLink.findFirst({
    where: { ...ASSISTANT_LINK_WHERE, workspaceId: scope.workspaceId, projectId: scope.projectId, isActive: true },
    select: { id: true, externalId: true, displayName: true },
  });
  return link ? { id: link.id, roomId: link.externalId, name: link.displayName ?? link.externalId } : null;
}

/**
 * Point a scope's Assistant link at a room. Refused when the room already
 * routes mentions to another scope: its threads would change hands silently.
 * Any other room this scope linked before is turned off.
 */
export async function setAssistantLink(
  db: PrismaClient,
  input: AssistantLinkScope & { roomId: string; roomName: string | null; userId: string },
) {
  const forRoom = await db.channelLink.findFirst({
    where: { ...ASSISTANT_LINK_WHERE, externalId: input.roomId },
    select: { id: true, isActive: true, workspaceId: true, projectId: true },
  });
  const sameScope = forRoom?.workspaceId === input.workspaceId && forRoom.projectId === input.projectId;
  if (forRoom?.isActive && !sameScope) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "That room already saves its Zoe threads in another project or workspace. Turn it off there first.",
    });
  }

  return db.$transaction(async (tx) => {
    await tx.channelLink.updateMany({
      where: {
        ...ASSISTANT_LINK_WHERE,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        isActive: true,
        externalId: { not: input.roomId },
      },
      data: { isActive: false },
    });
    const data = {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      displayName: input.roomName,
      isActive: true,
    };
    const link = forRoom
      ? await tx.channelLink.update({ where: { id: forRoom.id }, data })
      : await tx.channelLink.create({
          data: { ...data, ...ASSISTANT_LINK_WHERE, externalId: input.roomId, createdById: input.userId },
        });
    return { id: link.id, roomId: link.externalId };
  });
}

/** Turn a scope's Assistant link off. The gateway stops acting there; Room Actions stay. */
export async function disableAssistantLink(db: PrismaClient, scope: AssistantLinkScope): Promise<number> {
  const result = await db.channelLink.updateMany({
    where: { ...ASSISTANT_LINK_WHERE, workspaceId: scope.workspaceId, projectId: scope.projectId, isActive: true },
    data: { isActive: false },
  });
  return result.count;
}

/** Every room the gateway may stay in and act in: the rooms with an active Assistant link. */
export async function listAssistantRooms(db: PrismaClient) {
  const links = await db.channelLink.findMany({
    where: { ...ASSISTANT_LINK_WHERE, isActive: true },
    select: { externalId: true, workspaceId: true, projectId: true },
    orderBy: { createdAt: "asc" },
  });
  return links.map((l) => ({ roomId: l.externalId, workspaceId: l.workspaceId, projectId: l.projectId }));
}
