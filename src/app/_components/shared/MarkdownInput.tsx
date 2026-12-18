"use client";

import { useCallback, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ActionIcon, SegmentedControl, Textarea, Tooltip } from "@mantine/core";
import {
  IconBold,
  IconItalic,
  IconList,
  IconLink,
} from "@tabler/icons-react";
import { MarkdownRenderer } from "~/app/_components/shared/MarkdownRenderer";
import { Panel } from "~/app/_components/ui";
import { handleLinkPaste } from "~/lib/content/pasteLink";

interface MarkdownInputProps {
  value: string;
  /** Called with the new value and the caret position after the change. */
  onChange: (value: string, cursorPos: number) => void;
  placeholder?: string;
  disabled?: boolean;
  minRows?: number;
  maxRows?: number;
  /** Names rendered as mention badges in the preview. */
  mentionNames?: string[];
  /**
   * What the Preview tab renders instead of `value`, when they differ — e.g.
   * a composer that shows display-text mentions (`@Name`) while writing but
   * submits canonical markup passes the expanded form here, so the preview
   * matches what the feed will show.
   */
  previewContent?: string;
  /** Receives the underlying textarea element (for cursor/mention handling). */
  textareaRef?: (el: HTMLTextAreaElement | null) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  /** Hint / helper row under the editor (e.g. "Cmd+Enter to send"). */
  hint?: ReactNode;
  /** Slot rendered on the toolbar's right (e.g. a cancel icon). */
  rightSection?: ReactNode;
  /**
   * The composer's buttons (Comment, Save, Cancel, Post update). Setting it
   * draws the input as one framed composer: toolbar on top, text in the
   * middle, and a footer with the `hint` on the left and these buttons at the
   * bottom right, inside the frame. Every box that posts into a feed
   * (comments, replies, notes, status updates) uses this mode, so they all
   * look and behave the same.
   */
  actions?: ReactNode;
  /** In composer mode, a row drawn inside the frame above the toolbar (e.g. a status picker). */
  header?: ReactNode;
  /** Overlay rendered inside the editor's relative container (mention dropdown). */
  overlay?: ReactNode;
  /** Visual style of the textarea. */
  variant?: "default" | "unstyled";
  /** Focus the textarea on mount (a composer opened by a click). */
  autoFocus?: boolean;
}

type ToolbarAction = "bold" | "italic" | "list" | "link";

const TOOLBAR_ICON_STYLE = {
  "--ai-color": "var(--color-text-secondary)",
} as CSSProperties;

/**
 * Canonical Markdown input (ADR-0017): an autosizing textarea with a small
 * formatting toolbar and a Write|Preview toggle. Always emits Markdown — never
 * HTML. Preview renders through the canonical MarkdownRenderer (compact), so
 * what you preview is exactly what the feed will show.
 *
 * Two looks: a field (toolbar, then a bordered textarea) for forms and
 * in-place editors, and a framed composer (`actions` set) for anything that
 * posts into a feed — one box with the buttons in its footer, bottom right.
 *
 * Controlled: the parent owns `value`. Mentions and image paste are layered on
 * by the parent via onChange/onKeyDown/onPaste (see CommentInput). Pasting a
 * URL over selected text links it, after the parent's onPaste has had its turn.
 */
export function MarkdownInput({
  value,
  onChange,
  placeholder,
  disabled = false,
  minRows = 3,
  maxRows = 10,
  mentionNames,
  previewContent,
  textareaRef,
  onKeyDown,
  onPaste,
  autoFocus = false,
  hint,
  rightSection,
  actions,
  header,
  overlay,
  variant = "default",
}: MarkdownInputProps) {
  const framed = actions !== undefined;
  const [tab, setTab] = useState<"write" | "preview">("write");
  const elRef = useRef<HTMLTextAreaElement | null>(null);

  const setRef = useCallback(
    (el: HTMLTextAreaElement | null) => {
      elRef.current = el;
      textareaRef?.(el);
    },
    [textareaRef],
  );

  const applyAction = useCallback(
    (action: ToolbarAction) => {
      const el = elRef.current;
      const start = el?.selectionStart ?? value.length;
      const end = el?.selectionEnd ?? value.length;
      const selected = value.slice(start, end);

      let next = value;
      let cursor = end;

      if (action === "bold" || action === "italic") {
        const marker = action === "bold" ? "**" : "*";
        const inner = selected || (action === "bold" ? "bold text" : "italic text");
        next = value.slice(0, start) + marker + inner + marker + value.slice(end);
        cursor = start + marker.length + inner.length + marker.length;
      } else if (action === "link") {
        const text = selected || "text";
        const snippet = `[${text}](url)`;
        next = value.slice(0, start) + snippet + value.slice(end);
        cursor = start + snippet.length;
      } else if (action === "list") {
        // Prefix each line of the selection (or the current line) with "- ".
        const lineStart = value.lastIndexOf("\n", start - 1) + 1;
        const block = value.slice(lineStart, end) || "";
        const prefixed = block
          .split("\n")
          .map((line) => (line.startsWith("- ") ? line : `- ${line}`))
          .join("\n");
        next = value.slice(0, lineStart) + prefixed + value.slice(end);
        cursor = lineStart + prefixed.length;
      }

      onChange(next, cursor);
      // Restore focus + caret after the controlled re-render.
      requestAnimationFrame(() => {
        const node = elRef.current;
        if (node) {
          node.focus();
          node.setSelectionRange(cursor, cursor);
        }
      });
    },
    [onChange, value],
  );

  const toolbarButton = (
    action: ToolbarAction,
    label: string,
    Icon: typeof IconBold,
  ) => (
    <Tooltip label={label} withArrow>
      <ActionIcon
        variant="subtle"
        color="gray"
        size="sm"
        disabled={disabled}
        // Mantine's subtle gray is gray-5 under the theme's primaryShade 5:
        // too pale on light surfaces. The icon takes the secondary text token
        // in every theme; Mantine's disabled colour still wins when disabled.
        style={TOOLBAR_ICON_STYLE}
        onClick={() => applyAction(action)}
        aria-label={label}
      >
        <Icon size={16} />
      </ActionIcon>
    </Tooltip>
  );

  const toolbar = (
    <div className={framed ? "flex items-center gap-1 px-2 pt-2" : "mb-2 flex items-center gap-1"}>
      <SegmentedControl
        size="xs"
        value={tab}
        onChange={(v) => setTab(v as "write" | "preview")}
        data={[
          { label: "Write", value: "write" },
          { label: "Preview", value: "preview" },
        ]}
      />
      {tab === "write" && (
        <div className="flex items-center gap-0.5">
          {toolbarButton("bold", "Bold", IconBold)}
          {toolbarButton("italic", "Italic", IconItalic)}
          {toolbarButton("list", "Bullet list", IconList)}
          {toolbarButton("link", "Link", IconLink)}
        </div>
      )}
      {rightSection && <div className="ml-auto">{rightSection}</div>}
    </div>
  );

  // In composer mode the frame draws the box, so the textarea is unstyled.
  const unstyled = framed || variant === "unstyled";
  const editor = (
    <div className={framed ? "relative px-3 py-2" : "relative"}>
      <Textarea
        ref={setRef}
        value={value}
        onChange={(e) =>
          onChange(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)
        }
        onKeyDown={onKeyDown}
        onPaste={(e) => {
          onPaste?.(e);
          handleLinkPaste(e, onChange);
        }}
        placeholder={placeholder}
        minRows={minRows}
        maxRows={maxRows}
        autosize
        autoFocus={autoFocus}
        variant={unstyled ? "unstyled" : "default"}
        disabled={disabled}
        styles={
          unstyled
            ? // The frame (or the host) shows focus; no second ring inside it.
              { input: { color: "var(--color-text-primary)", padding: 0, border: "none" } }
            : {
                input: {
                  backgroundColor: "var(--color-surface-secondary)",
                  borderColor: "var(--color-border-primary)",
                  color: "var(--color-text-primary)",
                },
              }
        }
      />
      {overlay}
    </div>
  );

  const previewBody = value.trim() ? (
    <MarkdownRenderer
      content={previewContent ?? value}
      variant="compact"
      mentionNames={mentionNames}
    />
  ) : (
    <p className="text-sm text-text-muted">Nothing to preview yet.</p>
  );

  if (framed) {
    return (
      <Panel
        padding="none"
        radius="md"
        className="transition-colors focus-within:border-border-focus"
        data-testid="markdown-composer"
      >
        {header && <div className="px-3 pt-3">{header}</div>}
        {toolbar}
        {tab === "write" ? (
          editor
        ) : (
          <div className="min-h-[4rem] px-3 py-2">{previewBody}</div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-border-primary px-3 py-2">
          <div className="min-w-0 flex-1 text-xs text-text-muted">{hint}</div>
          <div className="ml-auto flex items-center gap-2">{actions}</div>
        </div>
      </Panel>
    );
  }

  return (
    <div>
      {toolbar}

      {tab === "write" ? (
        editor
      ) : (
        <div className="min-h-[4rem] rounded-md border border-border-primary bg-surface-secondary px-3 py-2">
          {previewBody}
        </div>
      )}

      {hint && <div className="mt-1 text-xs text-text-muted">{hint}</div>}
    </div>
  );
}
