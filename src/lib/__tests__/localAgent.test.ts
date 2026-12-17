import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getLocalAgentBridge,
  setUpThisDevice,
  stopOnThisDevice,
  type LocalAgentBridge,
  type LocalAgentChatEvent,
  type LocalAgentChatTurn,
  type LocalAgentStatus,
} from "../localAgent";

type MutableWindow = Window & { __TAURI_INTERNALS__?: unknown };

function win(): MutableWindow {
  return window as MutableWindow;
}

const READY: LocalAgentStatus = {
  driver: {
    state: "ready",
    version: "1.2.3",
    displayName: "Fake CLI",
    installUrl: "https://example.test/install",
    signInHint: "Run `fake` in Terminal.",
  },
  hasKey: false,
  keyId: null,
  keyRefused: false,
  deviceName: "Test Mac",
};

afterEach(() => {
  delete win().__TAURI_INTERNALS__;
});

describe("getLocalAgentBridge", () => {
  it("is null in a browser", () => {
    expect(getLocalAgentBridge()).toBeNull();
  });

  it("reads the status the shell reports", async () => {
    const invoke = vi.fn().mockResolvedValue(READY);
    win().__TAURI_INTERNALS__ = { invoke };

    await expect(getLocalAgentBridge()!.status()).resolves.toEqual(READY);
    expect(invoke).toHaveBeenCalledWith("local_agent_status");
  });

  it("reads a shell build that does not report a refused key as not refused", async () => {
    const { keyRefused: _unreported, ...older } = READY;
    win().__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(older) };

    await expect(getLocalAgentBridge()!.status()).resolves.toEqual(READY);
  });

  it("asks the shell for the key again", async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    win().__TAURI_INTERNALS__ = { invoke };

    await getLocalAgentBridge()!.retryKey();
    expect(invoke).toHaveBeenCalledWith("local_agent_retry_key");
  });

  it("rejects a status it cannot read, so an old shell build reads as not available", async () => {
    win().__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue({ driver: { state: "sideways" } }) };

    await expect(getLocalAgentBridge()!.status()).rejects.toThrow(/did not report a local agent status/);
  });

  it("reads a status with no key id, from a shell that cannot run a chat turn, as no key id", async () => {
    const { keyId: _keyId, ...older } = READY;
    win().__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue({ ...older, hasKey: true }) };

    await expect(getLocalAgentBridge()!.status()).resolves.toMatchObject({ hasKey: true, keyId: null });
  });

  it("hands the key to the shell under the names the command takes", async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    win().__TAURI_INTERNALS__ = { invoke };

    await getLocalAgentBridge()!.storeKey({ keyId: "key_1", secret: "exp_agent_secret" });

    expect(invoke).toHaveBeenCalledWith("local_agent_store_key", { keyId: "key_1", secret: "exp_agent_secret" });
  });

  it("forgets the key and reads back only its id", async () => {
    const invoke = vi.fn().mockResolvedValue({ keyId: "key_1" });
    win().__TAURI_INTERNALS__ = { invoke };

    await expect(getLocalAgentBridge()!.forgetKey()).resolves.toEqual({ keyId: "key_1" });
    expect(invoke).toHaveBeenCalledWith("local_agent_forget_key");

    invoke.mockResolvedValue({ keyId: null });
    await expect(getLocalAgentBridge()!.forgetKey()).resolves.toEqual({ keyId: null });
  });
});

describe("setUpThisDevice", () => {
  function bridge(overrides: Partial<LocalAgentBridge> = {}): LocalAgentBridge {
    return {
      status: vi.fn().mockResolvedValueOnce(READY).mockResolvedValue({ ...READY, hasKey: true }),
      storeKey: vi.fn().mockResolvedValue(undefined),
      retryKey: vi.fn().mockResolvedValue(undefined),
      forgetKey: vi.fn().mockResolvedValue({ keyId: null }),
      ...overrides,
    };
  }

  it("creates a key named after the device and gives it to the shell", async () => {
    const shell = bridge();
    const createKey = vi.fn().mockResolvedValue({ keyId: "key_1", secret: "exp_agent_secret" });
    const revokeKey = vi.fn();

    const status = await setUpThisDevice({ bridge: shell, createKey, revokeKey });

    expect(createKey).toHaveBeenCalledWith("Test Mac");
    expect(shell.storeKey).toHaveBeenCalledWith({ keyId: "key_1", secret: "exp_agent_secret" });
    expect(revokeKey).not.toHaveBeenCalled();
    expect(status.hasKey).toBe(true);
    // The page keeps nothing: what comes back carries no secret.
    expect(JSON.stringify(status)).not.toContain("exp_agent_secret");
  });

  it("revokes the new key when the shell cannot keep it", async () => {
    const shell = bridge({ storeKey: vi.fn().mockRejectedValue(new Error("keychain locked")) });
    const createKey = vi.fn().mockResolvedValue({ keyId: "key_1", secret: "exp_agent_secret" });
    const revokeKey = vi.fn().mockResolvedValue({ revoked: true });

    await expect(setUpThisDevice({ bridge: shell, createKey, revokeKey })).rejects.toThrow("keychain locked");

    expect(revokeKey).toHaveBeenCalledWith("key_1");
  });

  it("creates no key when the shell cannot report its status", async () => {
    const shell = bridge({ status: vi.fn().mockRejectedValue(new Error("not allowed by ACL")) });
    const createKey = vi.fn();

    await expect(setUpThisDevice({ bridge: shell, createKey, revokeKey: vi.fn() })).rejects.toThrow();

    expect(createKey).not.toHaveBeenCalled();
  });
});

describe("stopOnThisDevice", () => {
  function bridge(overrides: Partial<LocalAgentBridge> = {}): LocalAgentBridge {
    return {
      status: vi.fn().mockResolvedValue(READY),
      storeKey: vi.fn(),
      retryKey: vi.fn(),
      forgetKey: vi.fn().mockResolvedValue({ keyId: "key_1" }),
      startChatTurn: vi.fn(),
      ...overrides,
    };
  }

  it("takes the key off the device first, then revokes it", async () => {
    const order: string[] = [];
    const shell = bridge({
      forgetKey: vi.fn().mockImplementation(async () => {
        order.push("forget");
        return { keyId: "key_1" };
      }),
    });
    const revokeKey = vi.fn().mockImplementation(async () => {
      order.push("revoke");
    });

    const result = await stopOnThisDevice({ bridge: shell, revokeKey });

    expect(order).toEqual(["forget", "revoke"]);
    expect(revokeKey).toHaveBeenCalledWith("key_1");
    expect(result).toEqual({ status: READY, revokeError: null });
  });

  it("revokes nothing when the device held no key", async () => {
    const shell = bridge({ forgetKey: vi.fn().mockResolvedValue({ keyId: null }) });
    const revokeKey = vi.fn();

    const result = await stopOnThisDevice({ bridge: shell, revokeKey });

    expect(revokeKey).not.toHaveBeenCalled();
    expect(result.revokeError).toBeNull();
  });

  it("reports a revoke that failed, with the key already off the device", async () => {
    const shell = bridge();
    const revokeKey = vi.fn().mockRejectedValue(new Error("offline"));

    const result = await stopOnThisDevice({ bridge: shell, revokeKey });

    expect(shell.forgetKey).toHaveBeenCalled();
    expect(result).toEqual({ status: READY, revokeError: "offline" });
  });

  it("revokes nothing when the device could not forget the key", async () => {
    const shell = bridge({ forgetKey: vi.fn().mockRejectedValue(new Error("keychain locked")) });
    const revokeKey = vi.fn();

    await expect(stopOnThisDevice({ bridge: shell, revokeKey })).rejects.toThrow("keychain locked");

    expect(revokeKey).not.toHaveBeenCalled();
  });
});

describe("startChatTurn", () => {
  const TURN: LocalAgentChatTurn = {
    turnId: "turn_1",
    conversationId: "conv_1",
    message: "Hi",
    systemPrompt: "You are Aria.",
    history: [],
    model: null,
  };

  /** A shell that records its calls and lets the test send events. */
  function shell(startTurn: () => Promise<unknown> = () => Promise.resolve(null)) {
    const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
    let deliver: (message: unknown) => void = () => undefined;
    win().__TAURI_INTERNALS__ = {
      transformCallback: (callback: (message: unknown) => void) => {
        deliver = callback;
        return 7;
      },
      invoke: (cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, args });
        if (cmd === "plugin:event|listen") return Promise.resolve(42);
        return cmd === "local_agent_chat_turn" ? startTurn() : Promise.resolve(null);
      },
    };
    const send = (turnId: string, event: LocalAgentChatEvent) => deliver({ payload: { turnId, event } });
    return { calls, send };
  }

  it("listens before it starts the turn, hears only its own turn, and stops at the end", async () => {
    const { calls, send } = shell();
    const heard: LocalAgentChatEvent[] = [];

    await getLocalAgentBridge()!.startChatTurn(TURN, (event) => heard.push(event));
    send("another_turn", { type: "text", text: "not mine" });
    send("turn_1", { type: "text", text: "Hello." });
    send("turn_1", { type: "closed" });

    expect(calls.map((call) => call.cmd)).toEqual([
      "plugin:event|listen",
      "local_agent_chat_turn",
      "plugin:event|unlisten",
    ]);
    expect(calls[1]?.args).toEqual({ turn: TURN });
    expect(calls[2]?.args).toEqual({ event: "local-agent://chat", eventId: 42 });
    expect(heard).toEqual([{ type: "text", text: "Hello." }, { type: "closed" }]);
  });

  it("rejects in the shell's own words, and stops listening, when the turn cannot start", async () => {
    const { calls } = shell(() => Promise.reject("Fake CLI is signed out on this device."));

    await expect(getLocalAgentBridge()!.startChatTurn(TURN, vi.fn())).rejects.toThrow(
      "Fake CLI is signed out on this device.",
    );
    expect(calls.at(-1)?.cmd).toBe("plugin:event|unlisten");
  });
});

describe("holdsConversation", () => {
  it("asks the shell, and takes nothing but true for a yes", async () => {
    const answers: unknown[] = [true, false, null];
    const invoke = vi.fn((_cmd: string, _args?: Record<string, unknown>) => Promise.resolve(answers.shift()));
    win().__TAURI_INTERNALS__ = { invoke };
    const bridge = getLocalAgentBridge()!;

    expect(await bridge.holdsConversation("conv_1")).toBe(true);
    expect(await bridge.holdsConversation("conv_2")).toBe(false);
    expect(await bridge.holdsConversation("conv_3")).toBe(false);
    expect(invoke).toHaveBeenNthCalledWith(1, "local_agent_holds_conversation", { conversationId: "conv_1" });
  });
});
