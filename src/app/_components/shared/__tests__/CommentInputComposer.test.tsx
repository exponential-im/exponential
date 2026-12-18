/**
 * The comment box is one framed composer: toolbar, text, and a footer that
 * holds the send button (or Save / Cancel when editing) at the bottom right,
 * inside the frame. Every comment, reply and note box renders CommentInput,
 * so this layout is the app's only comment layout.
 */

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "~/test/test-utils";
import "@testing-library/jest-dom/vitest";

vi.mock("~/hooks/useImagePaste", () => ({
  useImagePaste: () => ({ handlePaste: vi.fn(), isUploading: false }),
}));
vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));

import { CommentInput } from "../CommentInput";

describe("CommentInput composer frame", () => {
  it("puts the send button inside the frame, after the text box", () => {
    render(<CommentInput onSubmit={vi.fn()} />);

    const frame = screen.getByTestId("markdown-composer");
    const textbox = within(frame).getByRole("textbox");
    const send = within(frame).getByRole("button", { name: "Comment" });

    // DOCUMENT_POSITION_FOLLOWING: the button comes after the text, not on
    // the toolbar row above it.
    expect(textbox.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(frame).getByText(/⌘↵ to send/)).toBeInTheDocument();
  });

  it("uses the caller's label and sends the trimmed text", async () => {
    const onSubmit = vi.fn<(content: string) => Promise<void>>().mockResolvedValue(undefined);
    render(<CommentInput onSubmit={onSubmit} submitLabel="Add note" />);

    const send = screen.getByRole("button", { name: "Add note" });
    expect(send).toBeDisabled();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  Called them  " } });
    fireEvent.click(send);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("Called them"));
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue(""));
  });

  it("shows Cancel and Save in the same footer when editing", () => {
    const onCancel = vi.fn();
    render(
      <CommentInput onSubmit={vi.fn()} editing={{ initialContent: "Old text", onCancel }} />,
    );

    const frame = screen.getByTestId("markdown-composer");
    expect(within(frame).getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(within(frame).queryByRole("button", { name: "Comment" })).not.toBeInTheDocument();

    fireEvent.click(within(frame).getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });

  it("draws a header row inside the frame", () => {
    render(<CommentInput onSubmit={vi.fn()} header={<span>Mode switch</span>} />);

    expect(
      within(screen.getByTestId("markdown-composer")).getByText("Mode switch"),
    ).toBeInTheDocument();
  });
});
