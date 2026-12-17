/**
 * A stand-in for the desktop shell's local agent (ADR-0091), for specs that
 * drive the chat drawer as it is inside the Mac app.
 *
 * It answers `local_agent_chat_turn` with the events the real shell sends for
 * a recorded CLI session (`src-tauri/src/local_agent/fixtures/chat_events.json`,
 * which a Rust test keeps true). The Rust side has its own tests.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type { Page } from "@playwright/test";

const EVENTS_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src-tauri/src/local_agent/fixtures/chat_events.json",
);

export type RecordedSession = "plainAnswer" | "mcpToolCall" | "modelRefused";

export interface FakeShellOptions {
  /** The runner key this device holds, or null for none. */
  keyId: string | null;
  deviceName?: string;
  driverState?: "ready" | "signed_out" | "not_installed";
  /** The conversations a session on this device has, besides those it works itself. */
  holds?: string[];
  /** This device has a local wiki. */
  hasWiki?: boolean;
  /** Milliseconds between two events of a turn. */
  pace?: number;
  /** The session each turn replays, in order; the last one repeats. */
  sessions?: RecordedSession[];
}

export const FAKE_CLI_NAME = "Fake CLI";

/** Install the shell before the page's own code runs. */
export async function installLocalAgentShell(page: Page, options: FakeShellOptions): Promise<void> {
  const recorded = JSON.parse(fs.readFileSync(EVENTS_FILE, "utf8")) as Record<string, Record<string, unknown>[]>;
  const sessions = (options.sessions ?? ["plainAnswer"]).map((name) =>
    (recorded[name] ?? []).map((event) => (event.type === "done" ? { ...event, keyId: options.keyId } : event)),
  );
  await page.addInitScript(
    ({ status, sessions, holds, hasWiki, pace }) => {
      const held = new Set(holds);
      const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
      const handlers = new Map<number, (message: unknown) => void>();
      let nextId = 1;
      let turns = 0;
      const answer = async (turnId: unknown) => {
        const events = sessions[Math.min(turns, sessions.length - 1)] ?? [];
        turns += 1;
        for (const event of events) {
          await new Promise((resolve) => setTimeout(resolve, pace));
          handlers.forEach((handler) => handler({ payload: { turnId, event } }));
        }
      };
      Object.assign(window, {
        __SHELL_CALLS__: calls,
        __TAURI_INTERNALS__: {
          transformCallback: (callback: (message: unknown) => void) => {
            const id = nextId++;
            handlers.set(id, callback);
            return id;
          },
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            calls.push({ cmd, args });
            switch (cmd) {
              case "local_agent_status":
                return status;
              case "plugin:event|listen":
                return args?.handler;
              case "plugin:event|unlisten":
                handlers.delete(Number(args?.eventId));
                return null;
              case "local_agent_chat_turn": {
                const turn = args?.turn as { turnId: string; conversationId: string };
                held.add(turn.conversationId);
                void answer(turn.turnId);
                return null;
              }
              case "wiki_status":
                return { root: "/Users/test/wiki", exists: hasWiki, git: hasWiki, pageCount: hasWiki ? 3 : 0 };
              case "local_agent_holds_conversation":
                return held.has(String(args?.conversationId));
              default:
                throw new Error(`no such command: ${cmd}`);
            }
          },
        },
      });
    },
    {
      sessions,
      holds: options.holds ?? [],
      hasWiki: options.hasWiki ?? false,
      pace: options.pace ?? 60,
      status: {
        driver: {
          state: options.driverState ?? "ready",
          version: options.driverState && options.driverState !== "ready" ? null : "1.2.3",
          displayName: FAKE_CLI_NAME,
          installUrl: "https://example.test/install",
          signInHint: "Run `fake` in Terminal and sign in there.",
        },
        hasKey: options.keyId !== null,
        keyId: options.keyId,
        deviceName: options.deviceName ?? "Test Mac",
      },
    },
  );
}

export interface SeenTurn {
  conversationId: string;
  talkingTo: string;
  message: string;
  systemPrompt: string;
  history: { role: string; content: string; known: boolean }[];
  model: string | null;
}

/** The turns the page asked this device to run. */
export async function turnsAskedOf(page: Page): Promise<SeenTurn[]> {
  return page.evaluate(() =>
    (window as unknown as { __SHELL_CALLS__: { cmd: string; args?: { turn?: unknown } }[] }).__SHELL_CALLS__
      .filter((call) => call.cmd === "local_agent_chat_turn")
      .map((call) => call.args?.turn),
  ) as Promise<SeenTurn[]>;
}
