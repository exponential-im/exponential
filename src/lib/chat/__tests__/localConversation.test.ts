import { describe, expect, it } from 'vitest';

import { markTurnOnDevice } from '../localConversation';

describe('markTurnOnDevice', () => {
  it('marks the last question and its answer, and nothing before them', () => {
    const marked = markTurnOnDevice([
      { type: 'human', content: 'Hosted question' },
      { type: 'ai', content: 'Hosted answer' },
      { type: 'human', content: 'Hi' },
      { type: 'ai', content: 'Hello.' },
    ]);
    expect(marked.map((message) => message.onDevice ?? false)).toEqual([false, false, true, true]);
  });

  it('leaves a conversation without a question alone', () => {
    const greeting = [{ type: 'ai' as const, content: "Hey! I'm Aria." }];
    expect(markTurnOnDevice(greeting)).toEqual(greeting);
  });
});
