import { ROOM_ACTION_SOURCE_TYPE } from "./constants";

export interface RoomThreadKey {
  roomId: string;
  threadRootEventId: string;
  assistantId: string;
  /** Where the Assistant link saved the thread: the link's project, else its workspace. */
  scopeId: string;
}

/**
 * The Room Action's `sourceId`: one per (thread, Assistant) in each scope the
 * room was linked to. A room whose link moves to another project or workspace
 * starts a new Room Action there: its threads must not go on in the old one.
 * A Matrix room id holds a colon (`!abc:syntro.fi`), so the parts are read
 * back from the end: the scope and Assistant ids (cuids) hold none.
 */
export function roomActionSourceId(key: RoomThreadKey): string {
  return `${key.roomId}:${key.threadRootEventId}:${key.assistantId}:${key.scopeId}`;
}

export function parseRoomActionSourceId(sourceId: string): RoomThreadKey | null {
  const parts = sourceId.split(":");
  const scopeId = parts.pop();
  const assistantId = parts.pop();
  const rest = parts.join(":");
  const eventStart = rest.lastIndexOf(":$");
  if (eventStart <= 0 || !assistantId || !scopeId) return null;
  return {
    roomId: rest.slice(0, eventStart),
    threadRootEventId: rest.slice(eventStart + 1),
    assistantId,
    scopeId,
  };
}

/** The Action columns that make an Action a Room Action. */
export function roomActionWhere(key: RoomThreadKey) {
  return { sourceType: ROOM_ACTION_SOURCE_TYPE, sourceId: roomActionSourceId(key) };
}
