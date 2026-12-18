/**
 * Editing a comment in place (ticket 1051): the pencil opens the same
 * Markdown comment editor a new comment is written in, on every surface that
 * renders a CommentThread. Stored `@[Name](id)` mentions are shown as `@Name`
 * and written back as markup; Save closes the editor, a failed save keeps it
 * open with the text, and Escape or Cancel discards.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "~/test/test-utils";
import "@testing-library/jest-dom/vitest";

vi.mock("~/hooks/useImagePaste", () => ({
  useImagePaste: () => ({ handlePaste: vi.fn(), isUploading: false }),
}));
vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));

import { CommentThread, type Comment } from "../CommentThread";
import type { MentionCandidate } from "~/hooks/useMentionAutocomplete";

const ME = "user-1";
const CANDIDATES: MentionCandidate[] = [{ id: "user-2", name: "Andi", type: "member" }];

const COMMENT: Comment = {
  id: "c-1",
  content: "@[Andi](user-2) what about cost?",
  createdAt: new Date("2026-12-10T09:00:00.000Z"),
  author: { id: ME, name: "James", image: null },
};

const onEditComment = vi.fn<(id: string, content: string) => Promise<void>>();

function renderThread(comment: Comment = COMMENT) {
  render(
    <CommentThread
      comments={[comment]}
      currentUserId={ME}
      onEditComment={onEditComment}
      onDeleteComment={vi.fn()}
      mentionCandidates={CANDIDATES}
      mentionNames={["Andi"]}
    />,
  );
}

function openEditor(): HTMLTextAreaElement {
  fireEvent.click(screen.getByLabelText("Edit comment"));
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}

beforeEach(() => {
  onEditComment.mockReset().mockResolvedValue(undefined);
});

describe("CommentThread in-place edit", () => {
  it("opens the Markdown comment editor on the comment, with mentions as display text", () => {
    renderThread();

    const textarea = openEditor();

    expect(textarea.value).toBe("@Andi what about cost?");
    // The same editor as the composer: formatting toolbar and Write/Preview.
    expect(screen.getByText("Preview")).toBeInTheDocument();
    expect(screen.getByLabelText("Bold")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
    // An edit is saved, not sent.
    expect(screen.queryByRole("button", { name: "Comment" })).not.toBeInTheDocument();
  });

  it("saves the edit with mentions written back as markup, then closes", async () => {
    renderThread();
    const textarea = openEditor();

    fireEvent.change(textarea, { target: { value: "@Andi what about the cost?" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(onEditComment).toHaveBeenCalledWith("c-1", "@[Andi](user-2) what about the cost?"),
    );
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
  });

  it("keeps the editor open with the text when the save fails", async () => {
    onEditComment.mockRejectedValue(new Error("nope"));
    renderThread();
    const textarea = openEditor();

    fireEvent.change(textarea, { target: { value: "half written" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onEditComment).toHaveBeenCalled());
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("half written");
  });

  it("discards on Escape and on Cancel without saving", () => {
    renderThread();

    fireEvent.keyDown(openEditor(), { key: "Escape" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    expect(onEditComment).not.toHaveBeenCalled();
  });

  it("offers no edit on someone else's comment", () => {
    renderThread({ ...COMMENT, author: { id: "user-9", name: "Other", image: null } });

    expect(screen.queryByLabelText("Edit comment")).not.toBeInTheDocument();
  });
});
