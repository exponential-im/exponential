import { afterEach, describe, expect, it, vi } from "vitest";

import { getLocalAgentBridge, setUpThisDevice, type LocalAgentBridge, type LocalAgentStatus } from "../localAgent";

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

  it("rejects a status it cannot read, so an old shell build reads as not available", async () => {
    win().__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue({ driver: { state: "sideways" } }) };

    await expect(getLocalAgentBridge()!.status()).rejects.toThrow(/did not report a local agent status/);
  });

  it("hands the key to the shell under the names the command takes", async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    win().__TAURI_INTERNALS__ = { invoke };

    await getLocalAgentBridge()!.storeKey({ keyId: "key_1", secret: "exp_agent_secret" });

    expect(invoke).toHaveBeenCalledWith("local_agent_store_key", { keyId: "key_1", secret: "exp_agent_secret" });
  });
});

describe("setUpThisDevice", () => {
  function bridge(overrides: Partial<LocalAgentBridge> = {}): LocalAgentBridge {
    return {
      status: vi.fn().mockResolvedValueOnce(READY).mockResolvedValue({ ...READY, hasKey: true }),
      storeKey: vi.fn().mockResolvedValue(undefined),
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
