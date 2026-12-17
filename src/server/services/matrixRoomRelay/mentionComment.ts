import { cap, formatThreadContent, MESSAGE_TEXT_LIMIT, newContentMarker, type RoomMessage } from "./threadContent";

/**
 * A follow-up mention as a comment on its Room Action (ADR-0094, V2). The
 * first line links to the mention in Matrix. That link is also the record of
 * which mention a comment holds: the gateway sends a mention again when it
 * got no answer, and the finish hook looks for mentions, not for any comment.
 */
export const MENTION_COMMENT_PREFIX = "[Asked in the Matrix room](https://matrix.to/#/";

/** The mention's text without the mention itself. */
export function stripBotMention(body: string): string {
  return body.replace(/^\s*@zoe(:\S+)?[:,]?\s*/i, "");
}

/**
 * The comment: the question in the sender's own words, then what others wrote
 * in the thread since the last mention, between content markers. Text from a
 * room must not notify anyone in the app, so `@[Name](id)` markup is broken.
 */
export function formatMentionComment(input: {
  roomId: string;
  eventId: string;
  body: string;
  newMessages: RoomMessage[];
}): string {
  const link = `${MENTION_COMMENT_PREFIX}${encodeURIComponent(input.roomId)}/${encodeURIComponent(input.eventId)})`;
  const question = stripBotMention(input.body).trim();
  const text = [
    cap(question.length > 0 ? question : input.body.trim(), MESSAGE_TEXT_LIMIT),
    ...(input.newMessages.length > 0 ? [formatThreadContent(input.newMessages, newContentMarker())] : []),
  ].join("\n\n");
  return `${link}\n\n${text.replaceAll("@[", "@ [")}`;
}

/** The Matrix event a mention comment holds, or null for any other comment. */
export function mentionEventIdOf(content: string): string | null {
  if (!content.startsWith(MENTION_COMMENT_PREFIX)) return null;
  const encoded = /^[^/)\s]+\/([^)\s]+)\)/.exec(content.slice(MENTION_COMMENT_PREFIX.length))?.[1];
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null; // edited by hand
  }
}

/** The thread's messages after the last one that was itself a mention we hold. */
export function messagesSinceLastMention(
  messages: RoomMessage[],
  knownMentionIds: ReadonlySet<string>,
  mentionEventId: string,
): RoomMessage[] {
  const last = messages
    .map((m) => m.eventId !== mentionEventId && knownMentionIds.has(m.eventId))
    .lastIndexOf(true);
  return messages.slice(last + 1).filter((m) => m.eventId !== mentionEventId);
}
