/**
 * Pure parser for the /api/chat/stream wire protocol.
 *
 * The stream is plain model text interleaved with two sentinel frame types:
 *
 *  - `__exp_tool__:{...}\n`  — mid-stream structured tool-call events
 *    (phase: call/result/error). Multiple per stream.
 *  - `__exp_meta__:{...}\n`  — a single final frame carrying
 *    `{ interactionId, modelId }`.
 *
 * The parser is cumulative and stateless: feed it the *entire* buffer received
 * so far and it returns what should be rendered right now. Re-parsing the same
 * frames is idempotent, which is what makes a pure function safe here — the
 * caller just calls it again on every chunk. Shared by every surface that
 * consumes the chat stream (the Zoe drawer via ManyChat, the Zoe canvas).
 */

// Pure regex helper, no server dependencies — imported rather than reimplemented
// so client-shown error text is masked by exactly the rule the server logs use.
import { maskTokenLike } from '~/server/utils/redactToolArgs';
import { asToolErrorKind, classifyToolError, type ToolErrorKind } from './toolErrors';

// One agent tool invocation, accumulated from __exp_tool__ frames.
export interface ToolCall {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  /**
   * The model-written step label ("Find Andi's open tickets in Cycle 17"),
   * cleaned by the route. Absent when the model wrote none; the row then
   * falls back to its table label.
   */
  intent?: string;
  status: 'running' | 'success' | 'error';
  /** What the failure means; drives the plain sentence the person sees. */
  errorKind?: ToolErrorKind;
  /**
   * The raw (masked) error text. The server sends it to admins only, so for
   * everyone else a failed call carries `errorKind` alone.
   */
  errorMsg?: string;
}

export interface ParsedChatStream {
  /**
   * The text to render: the buffer with the meta frame (and anything after
   * it), all complete tool frames, any incomplete trailing tool frame, and
   * keepalive characters removed.
   */
  displayText: string;
  /** Tool calls in first-seen order, each at its latest lifecycle state. */
  toolCalls: ToolCall[];
  /**
   * Where the answer starts in `displayText`: just after the last tool frame
   * (or a tool frame still arriving). Text before it was written while the
   * agent worked ("Let me look that up…") and belongs with the tool steps;
   * see `splitTurnText`. 0 when no tool frame has arrived. Optional because
   * the local wiki stream builds its own state without it.
   */
  answerOffset?: number;
  /** Set once the meta frame has fully arrived and parsed. */
  interactionId?: string;
}

const META_RE = /\n?__exp_meta__:([^\n]*)\n?/;
// Only fully terminated frames match; an incomplete tail is handled separately.
const TOOL_RE = /\n?__exp_tool__:([^\n]*)\n/g;
const TOOL_PREFIX = '__exp_tool__:';
// Zero-width-space keepalives the server emits on non-text chunks. They reset
// the reader's idle timer but must never appear in rendered text.
const KEEPALIVE_RE = /​/g;
// U+001E, the sentinel the route puts in front of each frame.
const RECORD_SEPARATOR_RE = /\u001E/g;

type ToolFramePayload =
  | { phase: 'call'; id: string; name: string; args?: Record<string, unknown>; intent?: string }
  | { phase: 'result'; id: string; name: string }
  | { phase: 'error'; id: string; name: string; kind?: string; msg?: string };

export function parseChatStreamBuffer(rawBuffer: string): ParsedChatStream {
  // The route writes every frame as `\n\u001E__exp_…`. Drop the record
  // separators first so the frame patterns take the newline with them;
  // otherwise a stray `\n\u001E` is left where each frame was, and a turn
  // that ends on a tool call looks like it has an answer after it.
  const buffer = rawBuffer.replace(RECORD_SEPARATOR_RE, '');
  let displayText = buffer;
  let interactionId: string | undefined;

  // Peel the meta frame (and anything after it) off before rendering so the
  // user never sees the sentinel. A frame whose JSON is still arriving simply
  // fails to parse this pass and succeeds on a later one.
  const metaMatch = META_RE.exec(buffer);
  if (metaMatch) {
    displayText = buffer.slice(0, metaMatch.index);
    try {
      const meta = JSON.parse(metaMatch[1] ?? '') as { interactionId?: string };
      if (meta.interactionId) interactionId = meta.interactionId;
    } catch {
      // Frame split across chunks: try again on the next, fuller buffer.
    }
  }

  // Keepalives go first so the answer offset below counts only rendered text.
  displayText = displayText.replace(KEEPALIVE_RE, '');

  // Extract every complete tool frame and fold it into the call map. A
  // `result`/`error` frame inherits `args` and `intent` from its earlier `call` frame,
  // which necessarily precedes it in the buffer.
  const toolCallsById = new Map<string, ToolCall>();
  // Characters removed so far, to map a frame's buffer offset to its position
  // in the rendered text.
  let removed = 0;
  let answerOffset = 0;
  displayText = displayText.replace(TOOL_RE, (match: string, json: string, offset: number) => {
    answerOffset = offset - removed;
    removed += match.length;
    try {
      const payload = JSON.parse(json) as ToolFramePayload;
      if (payload.phase === 'call') {
        toolCallsById.set(payload.id, {
          id: payload.id,
          name: payload.name,
          args: payload.args,
          ...(typeof payload.intent === 'string' && payload.intent !== '' ? { intent: payload.intent } : {}),
          status: 'running',
        });
      } else if (payload.phase === 'result') {
        const existing = toolCallsById.get(payload.id);
        toolCallsById.set(payload.id, {
          id: payload.id,
          name: payload.name,
          args: existing?.args,
          ...(existing?.intent ? { intent: existing.intent } : {}),
          status: 'success',
        });
      } else {
        const existing = toolCallsById.get(payload.id);
        toolCallsById.set(payload.id, {
          id: payload.id,
          name: payload.name,
          args: existing?.args,
          ...(existing?.intent ? { intent: existing.intent } : {}),
          status: 'error',
          // A frame from before `kind` existed still classifies from its text.
          errorKind: asToolErrorKind(payload.kind) ?? classifyToolError(payload.msg),
          errorMsg: payload.msg,
        });
      }
    } catch {
      // Malformed frame — drop it from the display anyway.
    }
    return '';
  });

  // Hide a partial frame at the tail (e.g. "...__exp_tool__:{partia") so the
  // sentinel doesn't briefly leak into the rendered text.
  const incompleteAt = displayText.lastIndexOf(TOOL_PREFIX);
  if (incompleteAt !== -1 && !displayText.slice(incompleteAt).includes('\n')) {
    displayText = displayText.slice(0, incompleteAt).replace(/\n$/, '');
    // A tool is starting, so everything written so far was working text.
    answerOffset = displayText.length;
  }

  return {
    displayText,
    toolCalls: Array.from(toolCallsById.values()),
    interactionId,
    answerOffset: Math.min(answerOffset, displayText.length),
  };
}

/** `local-agent`: the CLI on the person's own device failed, not this app's server. */
export type StreamFailureKind = 'transport' | 'idle-timeout' | 'auth' | 'model' | 'local-agent' | 'unknown';

/** A turn on the person's own device failed. The message is for them to read. */
export class LocalAgentChatError extends Error {
  override name = 'LocalAgentChatError';
}

/**
 * Bucket a thrown stream error into an actionable class. The decisive split is
 * `transport` (the HTTP body was cut mid-flight — a `TypeError`/network drop,
 * the dominant mobile failure) which is safe to auto-retry, vs. everything else
 * (idle stall, auth, model/agent error) which is not.
 */
export function classifyStreamError(error: unknown): { kind: StreamFailureKind; retryable: boolean } {
  if (!(error instanceof Error)) return { kind: 'unknown', retryable: false };
  // Before the text checks: the CLI's words can hold "connection" or "agent",
  // and the same turn run twice would spend the person's own plan twice.
  if (error instanceof LocalAgentChatError) return { kind: 'local-agent', retryable: false };
  const text = error.message.toLowerCase();
  if (error.name === 'AbortError' || text.includes('stream-idle-timeout')) {
    return { kind: 'idle-timeout', retryable: true };
  }
  if (text.includes('unauthorized') || text.includes('401') || text.includes('forbidden') || text.includes('403')) {
    return { kind: 'auth', retryable: false };
  }
  if (
    error.name === 'TypeError' ||
    text.includes('network') ||
    text.includes('failed to fetch') ||
    text.includes('load failed') ||
    text.includes('timeout') ||
    text.includes('stream request failed') ||
    text.includes('connection')
  ) {
    return { kind: 'transport', retryable: true };
  }
  // Provider-level refusals (billing, quota, rate limits). These arrive as a
  // plain sentence from the model vendor — "Your credit balance is too low to
  // access the Anthropic API" — with none of the words matched above, so they
  // used to land in `unknown` and render as "Something went wrong", hiding the
  // one fact that would have fixed it.
  if (
    text.includes('credit balance') ||
    text.includes('provider is unavailable') ||
    text.includes('quota') ||
    text.includes('billing') ||
    text.includes('insufficient_quota') ||
    text.includes('rate limit')
  ) {
    return { kind: 'model', retryable: false };
  }
  if (text.includes('mastra') || text.includes('agent')) {
    return { kind: 'model', retryable: false };
  }
  return { kind: 'unknown', retryable: false };
}

/**
 * The thrown error's own words, for display beneath the calm copy.
 *
 * Returns undefined when there's nothing worth showing. Capped because some
 * provider errors carry a whole stack trace, and a chat bubble is not a log
 * viewer.
 *
 * Masked with the same rule the server applies before an error message reaches
 * a log (`maskTokenLike`), because free-form provider text can echo a
 * credential back — "Invalid API key ff_live_…". The server-mediated path goes
 * further and shows the user nothing but a generic line
 * (`formatUserFacingStreamError`); that stays as it is. This is for errors
 * thrown at *this* end, where the alternative is not a safer message but no
 * message at all.
 */
export function describeStreamError(error: unknown): string | undefined {
  const raw =
    error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  // Providers often append a stack after the sentence; the first line is the
  // part a human reads.
  const message = maskTokenLike(raw.split('\n')[0]?.trim() ?? '');
  if (!message) return undefined;
  return message.length > 240 ? `${message.slice(0, 240)}…` : message;
}
