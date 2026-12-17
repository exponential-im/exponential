/** The badge in the chat headers: who answers, in words and in colour. */

import { afterEach, describe, expect, test } from "vitest";
import { cleanup, fireEvent, render, screen } from "~/test/test-utils";
import "@testing-library/jest-dom/vitest";
import type { ChatBrain } from "~/lib/chat/chatBrain";

import { BrainBadge } from "../BrainBadge";

const onThisMac = (model: string | null): ChatBrain => ({
  kind: "local",
  name: "Fake CLI",
  deviceName: "Test Mac",
  keyId: "key_1",
  model,
});

const badge = () => screen.getByTestId("chat-brain");

async function tooltip() {
  fireEvent.mouseEnter(badge().parentElement!);
  return screen.findByRole("tooltip");
}

afterEach(cleanup);

describe("BrainBadge", () => {
  test("shows nothing until it is known who answers", () => {
    render(<BrainBadge brain={null} isReadOnly={false} />);
    expect(screen.queryByTestId("chat-brain")).not.toBeInTheDocument();
  });

  test("this Mac: names the model, and the tooltip names the CLI and the device", async () => {
    render(<BrainBadge brain={onThisMac("haiku")} isReadOnly={false} />);
    expect(badge()).toHaveTextContent("On this Mac · Haiku");
    expect(await tooltip()).toHaveTextContent("Fake CLI on Test Mac answers, with the model haiku.");
  });

  test("a model that is not in the list is shown as it is typed", () => {
    render(<BrainBadge brain={onThisMac("claude-opus-4-1")} isReadOnly={false} />);
    expect(badge()).toHaveTextContent("On this Mac · claude-opus-4-1");
  });

  test("no chosen model names none", () => {
    render(<BrainBadge brain={onThisMac(null)} isReadOnly={false} />);
    expect(badge()).toHaveTextContent(/^On this Mac$/);
  });

  test("hosted instead of this Mac is a warning with the reason", async () => {
    render(<BrainBadge brain={{ kind: "hosted", insteadOfDevice: "Fake CLI is signed out." }} isReadOnly={false} />);
    expect(badge()).toHaveTextContent("Hosted · Mac unavailable");
    expect(await tooltip()).toHaveTextContent("Fake CLI is signed out.");
  });

  test("hosted by choice is no warning", () => {
    render(<BrainBadge brain={{ kind: "hosted" }} isReadOnly={false} />);
    expect(badge()).toHaveTextContent(/^Hosted$/);
  });

  test("a conversation on another device is read-only, whoever would answer here", () => {
    render(<BrainBadge brain={onThisMac("haiku")} isReadOnly />);
    expect(badge()).toHaveTextContent(/^Read-only$/);
  });

  test("a narrow header keeps the first words only", () => {
    render(<BrainBadge brain={onThisMac("haiku")} isReadOnly={false} isCompact />);
    expect(badge()).toHaveTextContent(/^On this Mac$/);
  });
});
