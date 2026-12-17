import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '~/providers/AgentModalProvider';
import { newTurnId, patchAnswer, patchTurn } from '../turnMessages';

const THREAD: ChatMessage[] = [
  { type: 'human', content: 'One', turnId: 't1' },
  { type: 'ai', content: 'First', turnId: 't1' },
  { type: 'human', content: 'Two', turnId: 't2' },
];

describe('patchAnswer', () => {
  it('changes the answer of its own turn, also when it is not the last message', () => {
    expect(patchAnswer(THREAD, 't1', { content: 'Changed' }).map(({ content }) => content)).toEqual([
      'One', 'Changed', 'Two',
    ]);
  });

  it('puts an answer after a question that has none, so a retry is always shown', () => {
    const thread = patchAnswer([...THREAD, { type: 'human', content: 'Three', turnId: 't3' }], 't2', { content: 'Second' });
    expect(thread.map(({ content }) => content)).toEqual(['One', 'First', 'Two', 'Second', 'Three']);
  });

  it('leaves another conversation alone', () => {
    expect(patchAnswer(THREAD, 'other', { content: 'Stray' })).toBe(THREAD);
  });
});

describe('patchTurn', () => {
  it('marks the question and the answer of one turn', () => {
    const marked = patchTurn(THREAD, 't1', { deviceKeyId: 'key_1' });
    expect(marked.map(({ deviceKeyId }) => deviceKeyId)).toEqual(['key_1', 'key_1', undefined]);
  });
});

describe('newTurnId', () => {
  it('is never the same twice', () => {
    expect(new Set(Array.from({ length: 50 }, newTurnId)).size).toBe(50);
  });
});
