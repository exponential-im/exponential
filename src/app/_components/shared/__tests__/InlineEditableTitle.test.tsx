/**
 * The in-place title field: saves a changed title on blur, snaps back on an
 * empty one unless the field may be cleared, and puts the stored text back
 * when the save is refused.
 */

import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "~/test/test-utils";
import "@testing-library/jest-dom/vitest";
import { InlineEditableTitle } from "../InlineEditableTitle";

function field() {
  return screen.getByLabelText("Title") as HTMLTextAreaElement;
}

function type(value: string) {
  fireEvent.change(field(), { target: { value } });
}

describe("InlineEditableTitle", () => {
  it("commits a changed, trimmed title on blur", () => {
    const onCommit = vi.fn();
    render(<InlineEditableTitle value="Old" editable onCommit={onCommit} ariaLabel="Title" />);
    type("  New  ");
    fireEvent.blur(field());
    expect(onCommit).toHaveBeenCalledWith("New");
  });

  it("does not commit an unchanged title", () => {
    const onCommit = vi.fn();
    render(<InlineEditableTitle value="Same" editable onCommit={onCommit} ariaLabel="Title" />);
    fireEvent.blur(field());
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("snaps an emptied title back by default", () => {
    const onCommit = vi.fn();
    render(<InlineEditableTitle value="Keep" editable onCommit={onCommit} ariaLabel="Title" />);
    type("   ");
    fireEvent.blur(field());
    expect(onCommit).not.toHaveBeenCalled();
    expect(field().value).toBe("Keep");
  });

  it("commits an emptied title as an empty string when it may be cleared", () => {
    const onCommit = vi.fn();
    render(
      <InlineEditableTitle value="Clear me" editable allowEmpty onCommit={onCommit} ariaLabel="Title" />,
    );
    type("");
    fireEvent.blur(field());
    expect(onCommit).toHaveBeenCalledWith("");
  });

  it("puts the stored title back when the save is refused", async () => {
    const onCommit = vi.fn(() => Promise.reject(new Error("refused")));
    render(<InlineEditableTitle value="Stored" editable onCommit={onCommit} ariaLabel="Title" />);
    type("Rejected");
    await act(async () => {
      fireEvent.blur(field());
      await Promise.resolve();
    });
    expect(field().value).toBe("Stored");
  });

  it("renders plain text for read-only viewers", () => {
    render(<InlineEditableTitle value="Read only" editable={false} onCommit={vi.fn()} ariaLabel="Title" />);
    expect(screen.queryByLabelText("Title")).not.toBeInTheDocument();
    expect(screen.getByText("Read only")).toBeInTheDocument();
  });
});
