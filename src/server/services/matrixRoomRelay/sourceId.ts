import { ROOM_ACTION_SOURCE_TYPE } from "./constants";

export interface RoomThreadKey {
  roomId: string;
  threadRootEventId: string;
  assistantId: string;
}

/**
 * The Room Action's `sourceId`: one per (thread, Assistant). A Matrix room id
 * holds a colon (`!abc:syntro.fi`), so the parts are read back from the end:
 * the Assistant id (a cuid) and the event id (`$…`) hold none.
 */
export function roomActionSourceId(key: RoomThreadKey): string {
  return `${key.roomId}:${key.threadRootEventId}:${key.assistantId}`;
}

export function parseRoomActionSourceId(sourceId: string): RoomThreadKey | null {
  const lastColon = sourceId.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const assistantId = sourceId.slice(lastColon + 1);
  const rest = sourceId.slice(0, lastColon);
  const eventStart = rest.lastIndexOf(":$");
  if (eventStart <= 0 || !assistantId) return null;
  return {
    roomId: rest.slice(0, eventStart),
    threadRootEventId: rest.slice(eventStart + 1),
    assistantId,
  };
}

/** The Action columns that make an Action a Room Action. */
export function roomActionWhere(key: RoomThreadKey) {
  return { sourceType: ROOM_ACTION_SOURCE_TYPE, sourceId: roomActionSourceId(key) };
}
