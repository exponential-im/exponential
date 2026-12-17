/**
 * The "This Mac" row in Settings → Assistant → Delegation: what it says for
 * each driver state, when the button is enabled, and what Stop does.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "~/test/test-utils";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LOCAL_AGENT_STATUS_KEY } from "~/hooks/useChatBrain";
import type { LocalAgentStatus } from "~/lib/localAgent";

const { createRunnerKey, revokeRunnerKey, invalidateGetMine } = vi.hoisted(() => ({
  createRunnerKey: vi.fn(),
  revokeRunnerKey: vi.fn(),
  invalidateGetMine: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ assistant: { getMine: { invalidate: invalidateGetMine } } }),
    assistant: {
      createRunnerKey: { useMutation: () => ({ mutateAsync: createRunnerKey }) },
      revokeRunnerKey: { useMutation: () => ({ mutateAsync: revokeRunnerKey }) },
    },
  },
}));

import { RunOnThisDevice } from "../RunOnThisDevice";

type ShellWindow = Window & { __TAURI_INTERNALS__?: unknown };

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

/** A shell whose status the test can change, as the real one changes. */
function shell(initial: LocalAgentStatus) {
  const state = { status: initial, allowsKey: true };
  const invoke = vi.fn(async (command: string) => {
    if (command === "local_agent_status") return state.status;
    if (command === "local_agent_store_key") {
      state.status = { ...state.status, hasKey: true, keyId: "key_1" };
      return null;
    }
    if (command === "local_agent_retry_key") {
      if (state.allowsKey) state.status = { ...state.status, hasKey: true, keyRefused: false };
      return null;
    }
    if (command === "local_agent_forget_key") {
      state.status = { ...state.status, hasKey: false, keyId: null };
      return { keyId: "key_1" };
    }
    throw new Error(`unexpected command ${command}`);
  });
  (window as ShellWindow).__TAURI_INTERNALS__ = { invoke };
  return { invoke, state };
}

function renderRow(queryClient = new QueryClient()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <RunOnThisDevice assistantId="assistant_1" assistantName="Aria" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  createRunnerKey.mockReset().mockResolvedValue({ keyId: "key_1", secret: "exp_agent_secret" });
  revokeRunnerKey.mockReset().mockResolvedValue({ revoked: true });
  invalidateGetMine.mockReset();
});

afterEach(() => {
  cleanup();
  delete (window as ShellWindow).__TAURI_INTERNALS__;
});

describe("RunOnThisDevice", () => {
  test("renders nothing in a browser", () => {
    const { container } = renderRow();
    expect(container.querySelector('[data-testid="assistant-run-on-this-device"]')).toBeNull();
  });

  test("ready: shows the version and lets the owner set this Mac up", async () => {
    shell(READY);
    renderRow();

    const row = await screen.findByTestId("assistant-local-agent-driver-state");
    expect(row).toHaveTextContent("Fake CLI");
    expect(row).toHaveTextContent("Ready");
    expect(row).toHaveTextContent("Version 1.2.3");
    expect(screen.getByTestId("assistant-run-on-this-device-button")).toBeEnabled();
  });

  test("tells the chat at once, so its header does not show the state from before", async () => {
    shell(READY);
    const queryClient = new QueryClient();
    renderRow(queryClient);

    fireEvent.click(await screen.findByTestId("assistant-run-on-this-device-button"));

    await waitFor(() =>
      expect(queryClient.getQueryData(LOCAL_AGENT_STATUS_KEY)).toMatchObject({ keyId: "key_1" }),
    );
  });

  test("not installed: says so, links to the install page, and disables the button", async () => {
    shell({ ...READY, driver: { ...READY.driver, state: "not_installed", version: null } });
    renderRow();

    const row = await screen.findByTestId("assistant-local-agent-driver-state");
    expect(row).toHaveTextContent("Not installed");
    const link = screen.getByRole("link", { name: "Get Fake CLI" });
    expect(link).toHaveAttribute("href", "https://example.test/install");
    expect(screen.getByTestId("assistant-run-on-this-device-button")).toBeDisabled();
  });

  test("signed out: shows the driver's hint and disables the button", async () => {
    shell({ ...READY, driver: { ...READY.driver, state: "signed_out", version: null } });
    renderRow();

    const row = await screen.findByTestId("assistant-local-agent-driver-state");
    expect(row).toHaveTextContent("Signed out");
    // The hint is the driver's text; the backticks become code, not characters.
    expect(row).toHaveTextContent("Run fake in Terminal.");
    expect(screen.getByTestId("assistant-run-on-this-device-button")).toBeDisabled();
  });

  test("reads the state again when the window gets focus", async () => {
    const { state } = shell({ ...READY, driver: { ...READY.driver, state: "not_installed", version: null } });
    renderRow();
    await screen.findByText("Not installed");

    // The owner installs the CLI in Terminal and comes back.
    state.status = READY;
    fireEvent.focus(window);

    await screen.findByText("Ready");
    expect(screen.getByTestId("assistant-run-on-this-device-button")).toBeEnabled();
  });

  test("Run on this Mac creates a key named after the device and hands it to the shell", async () => {
    const { invoke } = shell(READY);
    renderRow();

    fireEvent.click(await screen.findByTestId("assistant-run-on-this-device-button"));

    await screen.findByTestId("assistant-stop-on-this-device-button");
    expect(createRunnerKey).toHaveBeenCalledWith({ id: "assistant_1", name: "Test Mac" });
    expect(invoke).toHaveBeenCalledWith("local_agent_store_key", { keyId: "key_1", secret: "exp_agent_secret" });
    // The secret is nowhere on the page.
    expect(document.body).not.toHaveTextContent("exp_agent_secret");
    expect(invalidateGetMine).toHaveBeenCalled();
  });

  test("a refused key says why runs wait, and Try again asks for it once more", async () => {
    const { state } = shell({ ...READY, keyRefused: true });
    state.allowsKey = false;
    renderRow();

    const retry = await screen.findByTestId("assistant-retry-key-button");
    expect(screen.getByText(/macOS did not let this app read its key/)).toHaveTextContent("Aria's runs wait");
    // A second key is not the answer: the device has one.
    expect(screen.queryByTestId("assistant-run-on-this-device-button")).not.toBeInTheDocument();

    // The owner refuses again.
    fireEvent.click(retry);
    expect(await screen.findByRole("alert")).toHaveTextContent("macOS still does not let this app read its key.");

    state.allowsKey = true;
    fireEvent.click(screen.getByTestId("assistant-retry-key-button"));
    await screen.findByTestId("assistant-stop-on-this-device-button");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(createRunnerKey).not.toHaveBeenCalled();
  });

  test("Stop running on this Mac forgets the key, then revokes it", async () => {
    const { invoke } = shell({ ...READY, hasKey: true });
    renderRow();

    fireEvent.click(await screen.findByTestId("assistant-stop-on-this-device-button"));

    await screen.findByTestId("assistant-run-on-this-device-button");
    expect(invoke).toHaveBeenCalledWith("local_agent_forget_key");
    expect(revokeRunnerKey).toHaveBeenCalledWith({ id: "assistant_1", keyId: "key_1" });
    expect(invalidateGetMine).toHaveBeenCalled();
  });

  test("a revoke that fails tells the owner where to revoke the key", async () => {
    shell({ ...READY, hasKey: true });
    revokeRunnerKey.mockRejectedValue(new Error("offline"));
    renderRow();

    fireEvent.click(await screen.findByTestId("assistant-stop-on-this-device-button"));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This Mac no longer holds the key, but the key could not be revoked: offline. Revoke it in the list of runner keys.",
      ),
    );
  });
});
