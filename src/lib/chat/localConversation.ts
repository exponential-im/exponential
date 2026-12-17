import type { ChatMessage } from '~/providers/AgentModalProvider';

/**
 * A conversation that a local agent works lives in a session of the CLI on one
 * device (ADR-0091). The app stores every turn like any other, with the device
 * and the session in the row's `sourceId`. These helpers read and write that,
 * so a conversation can tell which device has it.
 */

/** `AiInteractionHistory.platform` of a turn that a local agent worked. */
export const LOCAL_AGENT_PLATFORM = 'local-agent';

/** The `sourceId` of such a turn: "<runner key id>:<CLI session id>". */
export function localAgentSource(turn: { keyId: string; sessionId: string | null }): string {
  return `${turn.keyId}:${turn.sessionId ?? ''}`;
}

/** The runner key of the device that worked a stored turn, or undefined when none did. */
function deviceKeyOf(row: { platform: string; sourceId: string | null }): string | undefined {
  if (row.platform !== LOCAL_AGENT_PLATFORM || !row.sourceId) return undefined;
  return row.sourceId.split(':')[0] ?? undefined;
}

/** The parts of a stored turn (`aiInteraction.getConversationHistory`) that the chat shows. */
export interface StoredTurn {
  platform: string;
  sourceId: string | null;
  userMessage: string;
  aiResponse: string;
  agentName: string | null;
}

/** A stored conversation as the chat shows it. */
export function messagesFromHistory(turns: StoredTurn[]): ChatMessage[] {
  return turns.flatMap((turn) => {
    const deviceKeyId = deviceKeyOf(turn);
    const onDevice = deviceKeyId ? { deviceKeyId } : {};
    return [
      // A voice continuation (zoe speaking again after a tool result) is logged
      // with an empty userMessage: it has only the assistant bubble.
      ...(turn.userMessage ? [{ type: 'human' as const, content: turn.userMessage, ...onDevice }] : []),
      { type: 'ai' as const, content: turn.aiResponse, agentName: turn.agentName ?? undefined, ...onDevice },
    ];
  });
}

/** Mark the question and the answer of the turn that just ended on this device. */
export function markTurnOnDevice(messages: ChatMessage[], deviceKeyId: string): ChatMessage[] {
  const question = messages.map((message) => message.type).lastIndexOf('human');
  if (question === -1) return messages;
  return messages.map((message, index) => (index >= question ? { ...message, deviceKeyId } : message));
}

/**
 * The runner key of the device that has this conversation: the one that worked
 * its last local turn. Undefined for a conversation no local agent has worked.
 */
export function deviceKeyOfConversation(messages: ChatMessage[]): string | undefined {
  return [...messages].reverse().find((message) => message.deviceKeyId)?.deviceKeyId;
}
