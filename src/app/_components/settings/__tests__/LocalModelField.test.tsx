/**
 * The Model choice in Settings → Assistant → Delegation: what it shows for a
 * stored model, and what each choice saves.
 */

import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "~/test/test-utils";
import "@testing-library/jest-dom/vitest";

import { LocalModelField } from "../LocalModelField";

/** The field with a store behind it, as the settings page has. */
function renderField(stored: string | null, save: (model: string | null) => Promise<void> = async () => undefined) {
  const onSave = vi.fn(save);
  function Page() {
    const [value, setValue] = useState(stored);
    return (
      <LocalModelField
        value={value}
        isSaving={false}
        onSave={async (model) => {
          await onSave(model);
          setValue(model);
        }}
      />
    );
  }
  render(<Page />);
  return onSave;
}

const picker = () => screen.getByTestId("assistant-local-model");
const nameBox = () => screen.queryByTestId("assistant-local-model-name");

async function pick(label: string) {
  fireEvent.click(picker());
  const option = await screen.findByRole("option", { name: label });
  // Async, so that the save has settled when this returns.
  await act(async () => {
    fireEvent.click(option);
  });
}

async function type(name: string) {
  const box = screen.getByTestId("assistant-local-model-name");
  fireEvent.change(box, { target: { value: name } });
  await act(async () => {
    fireEvent.blur(box);
  });
}

afterEach(cleanup);

describe("LocalModelField", () => {
  test("no stored model shows the CLI default", () => {
    renderField(null);
    expect(picker()).toHaveValue("CLI default");
    expect(nameBox()).not.toBeInTheDocument();
  });

  test("a choice from the list saves at once", async () => {
    const onSave = renderField(null);
    await pick("Haiku");
    expect(onSave.mock.calls).toEqual([["haiku"]]);
    expect(picker()).toHaveValue("Haiku");
  });

  test("the CLI default is stored as no model", async () => {
    const onSave = renderField("opus");
    expect(picker()).toHaveValue("Opus");
    await pick("CLI default");
    expect(onSave.mock.calls).toEqual([[null]]);
  });

  test("a stored name that is not in the list is shown, and can be left for a listed one", async () => {
    const onSave = renderField("claude-opus-4-1");
    expect(picker()).toHaveValue("Other…");
    expect(nameBox()).toHaveValue("claude-opus-4-1");
    await pick("Sonnet");
    expect(onSave.mock.calls).toEqual([["sonnet"]]);
    expect(nameBox()).not.toBeInTheDocument();
  });

  test("Other saves nothing until a name is typed", async () => {
    const onSave = renderField("sonnet");
    await pick("Other…");
    expect(onSave).not.toHaveBeenCalled();
    await type("  claude-opus-4-1 ");
    expect(onSave.mock.calls).toEqual([["claude-opus-4-1"]]);
    expect(nameBox()).toHaveValue("claude-opus-4-1");
  });

  test("Other left empty goes back to the model that still applies", async () => {
    const onSave = renderField("sonnet");
    await pick("Other…");
    await type("   ");
    expect(nameBox()).not.toBeInTheDocument();
    expect(picker()).toHaveValue("Sonnet");
    expect(onSave).not.toHaveBeenCalled();
  });

  test("clearing a stored name means the CLI default", async () => {
    const onSave = renderField("claude-opus-4-1");
    await type("");
    expect(onSave.mock.calls).toEqual([[null]]);
    expect(picker()).toHaveValue("CLI default");
  });

  test("a save that fails keeps the typed name", async () => {
    const onSave = renderField(null, async () => {
      throw new Error("offline");
    });
    await pick("Other…");
    await type("my-model");
    expect(onSave).toHaveBeenCalledWith("my-model");
    expect(nameBox()).toHaveValue("my-model");
  });
});
