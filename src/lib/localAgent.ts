/**
 * The local agent, as the web app sees it (ADR-0091, CONTEXT.md **Local
 * agent**): the desktop shell works an Assistant's queued Agent runs, and the
 * chat turns its owner starts, on the owner's own coding-agent CLI.
 *
 * This module is the seam to the shell's `local_agent_*` commands
 * (`src-tauri/src/local_agent/`). It names no CLI vendor: every text that
 * names one comes back from the shell's driver in `LocalAgentStatus.driver`,
 * and callers show it as it is.
 *
 * The runner key passes through here once, from `assistant.createRunnerKey`
 * to the shell's keychain. Nothing in the page keeps it.
 */

/** What the shell's driver found on this device. */
export type LocalAgentDriverState = "not_installed" | "signed_out" | "ready";

export interface LocalAgentStatus {
  driver: {
    state: LocalAgentDriverState;
    /** The CLI's version, when the driver is ready and could read it. */
    version: string | null;
    /** The CLI's name, for display. */
    displayName: string;
    /** Where the user gets the CLI. The app never installs it. */
    installUrl: string;
    /** What the user does to sign in. The app never signs them in. */
    signInHint: string;
  };
  /** This device holds a runner key for this instance. */
  hasKey: boolean;
  /**
   * That key's id, or null when the device holds none. Also null in a shell
   * build from before chat turns, which cannot run one.
   */
  keyId: string | null;
  /**
   * The system did not let the shell read its key, so runs wait until
   * `retryKey`. False from a shell build that does not report it.
   */
  keyRefused: boolean;
  deviceName: string;
}

/** One chat turn, as the shell takes it (`ChatTurn` in `chat.rs`). */
export interface LocalAgentChatTurn {
  /** Made by the page; every event of the turn carries it. */
  turnId: string;
  conversationId: string;
  /**
   * The librarian of the local wiki gets the wiki's tools and none of the
   * app's, and keeps no session: it is told the whole conversation each turn.
   */
  talkingTo: "assistant" | "wiki";
  message: string;
  systemPrompt: string;
  /** What was said before this message, oldest first. */
  history: {
    role: "user" | "assistant";
    content: string;
    /** This conversation's CLI session already holds it, so a resumed turn leaves it out. */
    known: boolean;
  }[];
  /** The model the owner named for their Assistant, or null for the CLI's own. */
  model: string | null;
}

/** What the shell tells the page about a turn (`ChatEvent` in `chat.rs`). `closed` is always the last. */
export type LocalAgentChatEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string | null; server: string | null; tool: string; input: unknown }
  | { type: "tool_result"; callId: string | null; error: string | null }
  | {
      type: "done";
      keyId: string;
      sessionId: string | null;
      model: string | null;
      result: string | null;
      inputTokens: number | null;
      outputTokens: number | null;
    }
  | { type: "error"; message: string }
  | { type: "closed" };

export interface LocalAgentBridge {
  status: () => Promise<LocalAgentStatus>;
  /** Hand a new runner key to the shell's keychain. The shell never hands it back. */
  storeKey: (key: { keyId: string; secret: string }) => Promise<void>;
  /** Ask the system for the key again after it refused. Resolves once the owner answered. */
  retryKey: () => Promise<void>;
  /**
   * Take the runner key off this device. Returns the key's id, so the caller
   * can revoke it, or null when the device held no key. Never the secret.
   */
  forgetKey: () => Promise<{ keyId: string | null }>;
  /**
   * Start one chat turn. Resolves when the turn has started, and rejects with
   * the shell's own words when it cannot start. What the turn does arrives at
   * `onEvent`, up to and including `closed`.
   */
  startChatTurn: (turn: LocalAgentChatTurn, onEvent: (event: LocalAgentChatEvent) => void) => Promise<void>;
  /** Whether a session of the CLI on this device has this conversation. */
  holdsConversation: (conversationId: string) => Promise<boolean>;
}

/** The Tauri event the shell sends every turn's events on. */
const CHAT_EVENT = "local-agent://chat";

type TauriWindow = Window & {
  __TAURI_INTERNALS__?: {
    invoke?: Invoke;
    transformCallback?: (callback: (message: unknown) => void) => number;
  };
};

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

function invoker(): Invoke | null {
  if (typeof window === "undefined") return null;
  const invoke = (window as TauriWindow).__TAURI_INTERNALS__?.invoke;
  return typeof invoke === "function" ? invoke : null;
}

const DRIVER_STATES: readonly string[] = ["not_installed", "signed_out", "ready"];

/** Narrow an IPC result to a status; anything else is a shell this page cannot use. */
function asStatus(value: unknown): LocalAgentStatus {
  const status = value as Partial<LocalAgentStatus> | null;
  const driver = status?.driver;
  if (
    !status ||
    !driver ||
    !DRIVER_STATES.includes(driver.state) ||
    typeof driver.displayName !== "string" ||
    typeof driver.installUrl !== "string" ||
    typeof driver.signInHint !== "string" ||
    typeof status.hasKey !== "boolean" ||
    typeof status.deviceName !== "string"
  ) {
    throw new Error("This build of the desktop app did not report a local agent status");
  }
  return {
    driver: {
      state: driver.state,
      version: typeof driver.version === "string" ? driver.version : null,
      displayName: driver.displayName,
      installUrl: driver.installUrl,
      signInHint: driver.signInHint,
    },
    hasKey: status.hasKey,
    keyId: typeof status.keyId === "string" ? status.keyId : null,
    keyRefused: status.keyRefused === true,
    deviceName: status.deviceName,
  };
}

/** Listen for one turn's events. Resolves once the shell will deliver them. */
async function listenToTurn(
  invoke: Invoke,
  turnId: string,
  onEvent: (event: LocalAgentChatEvent) => void,
): Promise<() => void> {
  const transformCallback = (window as TauriWindow).__TAURI_INTERNALS__?.transformCallback;
  if (typeof transformCallback !== "function") {
    throw new Error("This build of the desktop app cannot send chat events");
  }
  const eventId = await invoke("plugin:event|listen", {
    event: CHAT_EVENT,
    target: { kind: "Any" },
    handler: transformCallback((message) => {
      const payload = (message as { payload?: { turnId?: unknown; event?: LocalAgentChatEvent } } | null)?.payload;
      if (payload?.turnId === turnId && payload.event) onEvent(payload.event);
    }),
  });
  return () => {
    void invoke("plugin:event|unlisten", { event: CHAT_EVENT, eventId }).catch(() => undefined);
  };
}

/**
 * The local agent bridge for this device, or null in a browser and in the
 * Electron shell. A Tauri build from before the local agent has the bridge
 * but not the commands: `status()` rejects there, and callers treat that as
 * "not available".
 */
export function getLocalAgentBridge(): LocalAgentBridge | null {
  const invoke = invoker();
  if (!invoke) return null;

  return {
    status: async () => asStatus(await invoke("local_agent_status")),
    storeKey: async ({ keyId, secret }) => {
      await invoke("local_agent_store_key", { keyId, secret });
    },
    retryKey: async () => {
      await invoke("local_agent_retry_key");
    },
    forgetKey: async () => {
      const forgotten = (await invoke("local_agent_forget_key")) as { keyId?: unknown } | null;
      return { keyId: typeof forgotten?.keyId === "string" ? forgotten.keyId : null };
    },
    startChatTurn: async (turn, onEvent) => {
      // Listen first: a fast answer must not arrive before anyone hears it.
      const stopListening = await listenToTurn(invoke, turn.turnId, (event) => {
        if (event.type === "closed") stopListening();
        onEvent(event);
      });
      try {
        await invoke("local_agent_chat_turn", { turn });
      } catch (error) {
        stopListening();
        // The shell rejects with a plain string.
        throw error instanceof Error ? error : new Error(String(error));
      }
    },
    holdsConversation: async (conversationId) =>
      (await invoke("local_agent_holds_conversation", { conversationId })) === true,
  };
}

/**
 * "Run on this Mac": create a runner key named after the device and hand it to
 * the shell. If the shell cannot keep the key, the key is revoked again, so no
 * key exists that no device holds. Returns the status after the change.
 */
export async function setUpThisDevice(deps: {
  bridge: LocalAgentBridge;
  createKey: (name: string) => Promise<{ keyId: string; secret: string }>;
  revokeKey: (keyId: string) => Promise<unknown>;
}): Promise<LocalAgentStatus> {
  const { deviceName } = await deps.bridge.status();
  const key = await deps.createKey(deviceName);
  try {
    await deps.bridge.storeKey({ keyId: key.keyId, secret: key.secret });
  } catch (error) {
    await deps.revokeKey(key.keyId).catch(() => undefined);
    throw error;
  }
  return deps.bridge.status();
}

/**
 * "Stop running on this Mac": take the key off the device, then revoke it.
 *
 * The order matters. Once the device has forgotten the key, it claims nothing
 * more. If the revoke then fails, the key still exists in the app but no
 * device holds it: `revokeError` says so, and the owner can revoke it from the
 * key list. Returns the status after the change.
 */
export async function stopOnThisDevice(deps: {
  bridge: LocalAgentBridge;
  revokeKey: (keyId: string) => Promise<unknown>;
}): Promise<{ status: LocalAgentStatus; revokeError: string | null }> {
  const { keyId } = await deps.bridge.forgetKey();
  let revokeError: string | null = null;
  if (keyId) {
    try {
      await deps.revokeKey(keyId);
    } catch (error) {
      revokeError = error instanceof Error ? error.message : String(error);
    }
  }
  return { status: await deps.bridge.status(), revokeError };
}
