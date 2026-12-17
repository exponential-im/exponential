import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LocalAgentBridge, LocalAgentChatEvent, LocalAgentChatTurn } from '../../localAgent';
import type { ChatStreamUpdate } from '../streamChatResponse';
import { classifyStreamError, LocalAgentChatError } from '../streamProtocol';
import { localTurnFrom, streamLocalAgentChat } from '../streamLocalAgentChat';

/**
 * What the shell sends for the recorded CLI sessions. A Rust test writes the
 * same file from the recordings (`chat.rs`), so this transport is tested
 * against what the shell really sends.
 */
const RECORDED = JSON.parse(
  readFileSync(join(process.cwd(), 'src-tauri/src/local_agent/fixtures/chat_events.json'), 'utf8'),
) as Record<'plainAnswer' | 'mcpToolCall' | 'modelRefused', LocalAgentChatEvent[]>;

const TURN: Omit<LocalAgentChatTurn, 'turnId'> = {
  conversationId: 'conv_1',
  talkingTo: 'assistant' as const,
  message: 'Hi',
  systemPrompt: 'You are Aria.',
  history: [],
  model: null,
};

function shellSending(events: LocalAgentChatEvent[]): Pick<LocalAgentBridge, 'startChatTurn'> & {
  started: LocalAgentChatTurn[];
} {
  const started: LocalAgentChatTurn[] = [];
  return {
    started,
    startChatTurn: async (turn, onEvent) => {
      started.push(turn);
      events.forEach(onEvent);
    },
  };
}

describe('streamLocalAgentChat', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('renders a plain answer and says where it ran', async () => {
    const shell = shellSending(RECORDED.plainAnswer);

    const result = await streamLocalAgentChat(shell, TURN);

    expect(result.displayText).toBe('The capital of France is Paris.');
    expect(result.answerOffset).toBe(0);
    expect(result.turn.keyId).toBe('key_1');
    expect(result.turn.sessionId).toBeTruthy();
    expect(shell.started[0]).toMatchObject(TURN);
    expect(shell.started[0]?.turnId).toBeTruthy();
  });

  it('starts a turn on a page served over plain http, which has no crypto.randomUUID', async () => {
    vi.stubGlobal('crypto', {});
    const shell = shellSending(RECORDED.plainAnswer);

    await streamLocalAgentChat(shell, TURN);

    expect(shell.started[0]?.turnId).toBeTruthy();
  });

  it('shows each tool step as it runs, and the text after the last one as the answer', async () => {
    const updates: ChatStreamUpdate[] = [];

    const result = await streamLocalAgentChat(shellSending(RECORDED.mcpToolCall), TURN, {
      onUpdate: (update) => updates.push(update),
    });

    expect(updates.map((update) => update.toolCalls.map((call) => call.status))).toEqual([
      [],
      ['running'],
      ['success'],
      ['success'],
      ['success'],
    ]);
    expect(result.toolCalls[0]).toMatchObject({ name: 'add_comments', status: 'success' });
    expect(result.displayText.slice(0, result.answerOffset)).toBe("I'll add the comment to the action.");
    expect(result.displayText.slice(result.answerOffset)).toContain('Added one comment to the action');
  });

  it('fails in the words of the CLI, and the same turn is not run again by itself', async () => {
    const failure = await streamLocalAgentChat(shellSending(RECORDED.modelRefused), TURN).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(LocalAgentChatError);
    expect((failure as Error).message).toMatch(/model/i);
    expect(classifyStreamError(failure)).toEqual({ kind: 'local-agent', retryable: false });
  });

  it('fails when the shell refuses the turn', async () => {
    const shell = { startChatTurn: () => Promise.reject(new Error('the connection is closed')) };

    const failure = await streamLocalAgentChat(shell, TURN).catch((e: unknown) => e);

    expect((failure as Error).message).toBe('the connection is closed');
    // "connection" alone would read as a network drop, which is tried again.
    expect(classifyStreamError(failure).retryable).toBe(false);
  });

  it('fails when the session ends without an answer', async () => {
    await expect(streamLocalAgentChat(shellSending([{ type: 'closed' }]), TURN)).rejects.toThrow(
      'it stopped without an answer',
    );
  });

  it('says what kind of failure a step had, and keeps the raw text out of the chat', async () => {
    const result = await streamLocalAgentChat(
      shellSending([
        { type: 'tool_call', id: 'c1', server: 'exponential', tool: 'create_action', input: { name: 'Buy milk' } },
        { type: 'tool_result', callId: 'c1', error: 'FORBIDDEN: no access' },
        ...RECORDED.plainAnswer,
      ]),
      TURN,
    );

    expect(result.toolCalls).toEqual([
      { id: 'c1', name: 'create_action', args: { name: 'Buy milk' }, status: 'error', errorKind: 'forbidden' },
    ]);
  });
});

describe('localTurnFrom', () => {
  it('puts the page context after the trusted prompt, marked as context', () => {
    const turn = localTurnFrom(
      [
        { role: 'system', content: 'They are on the Goals page.' },
        { role: 'assistant', content: "Hey! I'm Aria." },
        { role: 'user', content: 'I like tea.' },
        { role: 'assistant', content: 'Noted.', deviceKeyId: 'key_1' },
        { role: 'user', content: 'What do I like?' },
      ],
      'You are Aria.',
    );

    expect(turn.message).toBe('What do I like?');
    // The greeting is the page's, not something that was said.
    expect(turn.history).toEqual([
      { role: 'user', content: 'I like tea.', known: true },
      { role: 'assistant', content: 'Noted.', known: true },
    ]);
    expect(turn.systemPrompt.startsWith('You are Aria.\n\n[CLIENT CONTEXT')).toBe(true);
    expect(turn.systemPrompt).toContain('They are on the Goals page.');
  });

  it('does not tell the session again what came before its last turn', () => {
    const { history } = localTurnFrom(
      [
        { role: 'user', content: 'Asked before this ran locally' },
        { role: 'assistant', content: 'Hosted answer' },
        { role: 'user', content: 'Asked here', deviceKeyId: 'key_1' },
        { role: 'assistant', content: 'Local answer', deviceKeyId: 'key_1' },
        { role: 'user', content: 'And you, @Paddy?' },
        { role: 'assistant', content: 'No.' },
        { role: 'user', content: 'Why?' },
      ],
      'You are Aria.',
    );

    expect(history.map(({ known }) => known)).toEqual([true, true, true, true, false, false]);
  });
});
