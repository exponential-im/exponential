/**
 * Matrix room relay (ADR-0094): a `@zoe` mention in a linked Matrix room
 * becomes a Room Action assigned to the sender's own Assistant, and every
 * change of its run becomes a Room outbox row the gateway posts in the thread.
 */

/** `ChannelLink.kind` of an Assistant link: an inbound Matrix row that turns the relay on for one room. */
export const ASSISTANT_LINK_KIND = "assistant";

/** `Action.sourceType` of a Room Action. `sourceId` is `<roomId>:<rootEventId>:<assistantId>:<scopeId>`. */
export const ROOM_ACTION_SOURCE_TYPE = "matrix_thread";

/** `Action.source` of a Room Action: the runner reads it to know a room run. */
export const ROOM_ACTION_SOURCE = "matrix";

/** The changes of a Room run the gateway shows in the room. */
export const ROOM_OUTBOX_KINDS = [
  "queued",
  "claimed",
  "not_claimed",
  "waiting_on_owner",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
] as const;
export type RoomOutboxKind = (typeof ROOM_OUTBOX_KINDS)[number];

/** The outbox row each terminal run status writes. */
export const FINAL_OUTBOX_KIND = {
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  TIMED_OUT: "timed_out",
  CANCELLED: "cancelled",
} as const satisfies Record<string, RoomOutboxKind>;

/** How many unposted rows one outbox read returns. */
export const OUTBOX_READ_LIMIT = 50;
