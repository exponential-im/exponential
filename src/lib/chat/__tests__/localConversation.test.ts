import { describe, expect, it } from 'vitest';

import {
  deviceKeyOfConversation,
  localAgentSource,
  markTurnOnDevice,
  messagesFromHistory,
  type StoredTurn,
} from '../localConversation';

const stored = (turn: Partial<StoredTurn>): StoredTurn => ({
  platform: 'manychat',
  sourceId: null,
  userMessage: 'Question',
  aiResponse: 'Answer',
  agentName: null,
  ...turn,
});

describe('markTurnOnDevice', () => {
  it('marks the last question and its answer, and nothing before them', () => {
    const marked = markTurnOnDevice(
      [
        { type: 'human', content: 'Hosted question' },
        { type: 'ai', content: 'Hosted answer' },
        { type: 'human', content: 'Hi' },
        { type: 'ai', content: 'Hello.' },
      ],
      'key_1',
    );
    expect(marked.map((message) => message.deviceKeyId)).toEqual([undefined, undefined, 'key_1', 'key_1']);
  });

  it('leaves a conversation without a question alone', () => {
    const greeting = [{ type: 'ai' as const, content: "Hey! I'm Aria." }];
    expect(markTurnOnDevice(greeting, 'key_1')).toEqual(greeting);
  });
});

describe('messagesFromHistory', () => {
  it('gives each stored turn back as a question and an answer', () => {
    expect(messagesFromHistory([stored({ agentName: 'Aria' })])).toEqual([
      { type: 'human', content: 'Question' },
      { type: 'ai', content: 'Answer', agentName: 'Aria' },
    ]);
  });

  it('gives a voice continuation only its answer', () => {
    expect(messagesFromHistory([stored({ platform: 'voice', userMessage: '' })]).map(({ type }) => type)).toEqual(['ai']);
  });

  it('says which device worked a local turn, with or without a session', () => {
    const messages = messagesFromHistory([
      stored({}),
      stored({ platform: 'local-agent', sourceId: localAgentSource({ keyId: 'key_1', sessionId: 's-1' }) }),
      stored({ platform: 'local-agent', sourceId: localAgentSource({ keyId: 'key_2', sessionId: null }) }),
    ]);
    expect(messages.map((message) => message.deviceKeyId)).toEqual([
      undefined, undefined, 'key_1', 'key_1', 'key_2', 'key_2',
    ]);
  });

  it('does not read a device from the source of another platform', () => {
    const [message] = messagesFromHistory([stored({ platform: 'slack', sourceId: 'C123:456' })]);
    expect(message?.deviceKeyId).toBeUndefined();
  });
});

describe('deviceKeyOfConversation', () => {
  it('is the device of the last local turn, also after a hosted turn', () => {
    const messages = messagesFromHistory([
      stored({ platform: 'local-agent', sourceId: 'key_1:s-1' }),
      stored({ platform: 'local-agent', sourceId: 'key_2:s-2' }),
      stored({}),
    ]);
    expect(deviceKeyOfConversation(messages)).toBe('key_2');
  });

  it('is undefined for a conversation no local agent has worked', () => {
    expect(deviceKeyOfConversation(messagesFromHistory([stored({})]))).toBeUndefined();
  });
});
