import type { ChatMessage } from '~/providers/AgentModalProvider';

/**
 * A conversation the local agent works lives in a session of the CLI on one
 * device (ADR-0091). These helpers keep track of what that session knows.
 */

/** Mark the question and the answer of the turn that just ended on this device. */
export function markTurnOnDevice(messages: ChatMessage[]): ChatMessage[] {
  const question = messages.map((message) => message.type).lastIndexOf('human');
  if (question === -1) return messages;
  return messages.map((message, index) => (index >= question ? { ...message, onDevice: true } : message));
}
