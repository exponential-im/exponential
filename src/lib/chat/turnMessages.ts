import type { ChatMessage } from '~/providers/AgentModalProvider';

/**
 * A turn works for a while, and the person can open another conversation, or
 * come back to this one, in that time. So a turn changes only the two messages
 * that carry its id, and nothing when the open conversation does not have them.
 */

let turnsStarted = 0;

/** Not `crypto.randomUUID`: a self-hosted app on plain http does not have it. */
export function newTurnId(): string {
  turnsStarted += 1;
  return `${Date.now()}-${turnsStarted}`;
}

/** Change the answer of a turn, or put it after the question when there is none yet. */
export function patchAnswer(messages: ChatMessage[], turnId: string, patch: Partial<ChatMessage>): ChatMessage[] {
  const isAnswer = (message: ChatMessage) => message.turnId === turnId && message.type === 'ai';
  if (messages.some(isAnswer)) {
    return messages.map((message) => (isAnswer(message) ? { ...message, ...patch } : message));
  }
  const question = messages.findIndex((message) => message.turnId === turnId);
  if (question === -1) return messages;
  return [
    ...messages.slice(0, question + 1),
    { type: 'ai', agentName: 'Assistant', content: '', turnId, ...patch },
    ...messages.slice(question + 1),
  ];
}

/** Mark the question and the answer of a turn. */
export function patchTurn(messages: ChatMessage[], turnId: string, patch: Partial<ChatMessage>): ChatMessage[] {
  return messages.map((message) => (message.turnId === turnId ? { ...message, ...patch } : message));
}
