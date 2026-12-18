"use client";

import { useState, useRef, useEffect, useCallback, type ReactNode } from "react";
import { Button } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  useMentionAutocomplete,
  type MentionCandidate,
} from "~/hooks/useMentionAutocomplete";
import { MentionDropdown } from "~/app/_components/MentionDropdown";
import { useImagePaste } from "~/hooks/useImagePaste";
import { MarkdownInput } from "~/app/_components/shared/MarkdownInput";
import { collapseMentions, expandMentions } from "~/lib/content/mentionText";

interface CommentInputProps {
  onSubmit: (content: string) => Promise<void>;
  isSubmitting?: boolean;
  placeholder?: string;
  mentionCandidates?: MentionCandidate[];
  actionId?: string;
  /** Focus the editor on mount (a composer opened by a click). */
  autoFocus?: boolean;
  /**
   * Set to edit an existing comment in place: the editor opens on this stored
   * body (canonical `@[Name](id)` mentions are shown as `@Name`), the send
   * icon gives way to Save / Cancel, Escape cancels, and a successful save
   * leaves the text for the caller to close the editor. Requires `onCancel`.
   */
  editing?: { initialContent: string; onCancel: () => void };
  /** Label of the send button. Defaults to "Comment" ("Reply", "Add note"…). */
  submitLabel?: string;
  /** A row inside the frame above the toolbar (e.g. a Comment/Update switch). */
  header?: ReactNode;
  /** Receives the textarea, for callers that focus the composer from elsewhere. */
  textareaRef?: (el: HTMLTextAreaElement | null) => void;
}

/**
 * THE comment editor - the canonical Markdown input (toolbar + Write/Preview)
 * plus @mention autocomplete and image paste (ADR-0017). Always emits
 * Markdown. Writing a new comment and editing an existing one in place
 * (`editing`) are this same component, so both get the same toolbar, preview
 * and mentions on every surface.
 *
 * It draws as the framed composer (MarkdownInput `actions`): the send button
 * — or Save / Cancel when editing — sits in the frame's footer, bottom right,
 * under the text it sends. Never build a comment or note box by hand; render
 * this.
 */
export function CommentInput({
  onSubmit,
  isSubmitting = false,
  placeholder = "Add a comment...",
  mentionCandidates,
  actionId,
  autoFocus = false,
  editing,
  submitLabel = "Comment",
  header,
  textareaRef: externalTextareaRef,
}: CommentInputProps) {
  const hasMentions = mentionCandidates && mentionCandidates.length > 0;
  const isEditing = editing !== undefined;
  // Read once: the body the editor opens on. Later changes to the stored
  // comment must not overwrite what the person is typing.
  const [initialContent] = useState(() =>
    editing
      ? hasMentions
        ? collapseMentions(editing.initialContent, mentionCandidates ?? [])
        : editing.initialContent
      : "",
  );
  const [plainContent, setPlainContent] = useState(initialContent);
  const [isSaving, setIsSaving] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const mention = useMentionAutocomplete({
    candidates: mentionCandidates ?? [],
    initialText: initialContent,
  });

  // The active content: use mention-managed text when mentions are enabled
  const content = hasMentions ? mention.text : plainContent;
  const setContent = hasMentions ? mention.setText : setPlainContent;

  const mentionNames = mentionCandidates?.map((c) => c.name);
  const busy = isSubmitting || isSaving;

  // Image paste handling
  const { handlePaste: handleImagePaste, isUploading } = useImagePaste({
    actionId: actionId ?? "",
    onImageUploaded: (markdownRef) => {
      setContent(content + markdownRef + " ");
    },
  });

  const handleSubmit = useCallback(async () => {
    const trimmedContent = content.trim();
    if (!trimmedContent) return;

    // The textarea shows display-text mentions (@Name); the stored comment
    // carries the canonical @[Name](id) markup the server and renderer expect.
    const outgoing = hasMentions
      ? expandMentions(trimmedContent, mentionCandidates ?? [])
      : trimmedContent;

    setIsSaving(true);
    try {
      await onSubmit(outgoing);
      // An edit keeps its text: the caller closes the editor on success.
      if (!isEditing) setContent("");
    } catch {
      notifications.show({
        title: "Error",
        message: isEditing
          ? "Failed to save the comment. Please try again."
          : "Failed to add comment. Please try again.",
        color: "red",
      });
    } finally {
      setIsSaving(false);
    }
  }, [content, hasMentions, isEditing, mentionCandidates, onSubmit, setContent]);

  const handleChange = useCallback(
    (value: string, cursorPos: number) => {
      if (hasMentions) {
        mention.handleInputChange(value, cursorPos);
      } else {
        setPlainContent(value);
      }
    },
    [hasMentions, mention],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Let mention hook handle dropdown keys first
      if (hasMentions && mention.handleKeyDown(e)) {
        return;
      }

      // Submit on Cmd/Ctrl + Enter
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void handleSubmit();
      }
      if (e.key === "Escape" && editing) {
        e.preventDefault();
        editing.onCancel();
      }
    },
    [hasMentions, mention, handleSubmit, editing],
  );

  // After mention selection, restore cursor position in textarea. Skipped on
  // mount: running then steals focus from the host surface (e.g. a freshly
  // opened peek drawer) into the composer.
  const lastCursorRef = useRef<number | null>(null);
  useEffect(() => {
    if (!hasMentions || !textareaRef.current) return;
    const pos = mention.cursorPosition;
    if (lastCursorRef.current === null) {
      lastCursorRef.current = pos;
      return;
    }
    if (lastCursorRef.current === pos) return;
    lastCursorRef.current = pos;
    textareaRef.current.focus();
    textareaRef.current.setSelectionRange(pos, pos);
    // Only run when cursorPosition changes from mention selection
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mention.cursorPosition]);

  // Close dropdown on click outside
  useEffect(() => {
    if (!mention.showDropdown) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node) &&
        textareaRef.current &&
        !textareaRef.current.contains(event.target as Node)
      ) {
        mention.dismissDropdown();
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [mention.showDropdown, mention]);

  return (
    <div className="mt-2">
      <MarkdownInput
        value={content}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onPaste={actionId ? handleImagePaste : undefined}
        placeholder={placeholder}
        autoFocus={autoFocus}
        minRows={2}
        maxRows={6}
        disabled={busy || isUploading}
        mentionNames={mentionNames}
        previewContent={
          hasMentions ? expandMentions(content, mentionCandidates ?? []) : undefined
        }
        textareaRef={(el) => {
          textareaRef.current = el;
          externalTextareaRef?.(el);
        }}
        header={header}
        actions={
          editing ? (
            <>
              <Button size="xs" variant="subtle" color="gray" onClick={editing.onCancel} disabled={busy}>
                Cancel
              </Button>
              <Button
                size="xs"
                color="brand"
                onClick={() => void handleSubmit()}
                loading={busy}
                disabled={!content.trim()}
              >
                Save
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              color="brand"
              onClick={() => void handleSubmit()}
              loading={busy}
              disabled={!content.trim()}
            >
              {submitLabel}
            </Button>
          )
        }
        overlay={
          hasMentions && mention.showDropdown ? (
            <MentionDropdown
              ref={dropdownRef}
              candidates={mention.filteredCandidates}
              selectedIndex={mention.selectedIndex}
              onSelect={mention.selectCandidate}
              onHoverIndex={(index) => {
                mention.setSelectedIndex(index);
              }}
            />
          ) : null
        }
        hint={
          <>
            ⌘↵ to {isEditing ? "save · Esc to cancel" : "send"}
            {hasMentions ? " · @ to mention" : ""}
            {actionId ? " · Paste images" : ""}
            {isUploading ? " · Uploading image…" : ""}
          </>
        }
      />
    </div>
  );
}
