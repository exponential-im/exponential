"use client";

import { useState } from "react";
import { Text, Avatar, ActionIcon, Group, Badge } from "@mantine/core";
import { IconTrash, IconPencil } from "@tabler/icons-react";
import { formatDistanceToNow } from "date-fns";
import {
  getAvatarColor,
  getInitial,
  getColorSeed,
  getTextColor,
} from "~/utils/avatarColors";
import { MarkdownRenderer } from "~/app/_components/shared/MarkdownRenderer";
import { CommentInput } from "~/app/_components/shared/CommentInput";
import type { MentionCandidate } from "~/hooks/useMentionAutocomplete";

export interface CommentAuthor {
  id: string;
  name: string | null;
  image: string | null;
  /** An agent principal (e.g. an Assistant asking its question): badged like the mention dropdown. */
  isAgent?: boolean;
}

export interface Comment {
  id: string;
  content: string;
  createdAt: Date;
  updatedAt?: Date;
  author: CommentAuthor;
}

interface CommentThreadProps {
  comments: Comment[];
  onDeleteComment?: (commentId: string) => void;
  onEditComment?: (commentId: string, newContent: string) => Promise<void>;
  onDeleteImage?: (commentId: string, imageUrl: string) => void;
  currentUserId?: string;
  mentionNames?: string[];
  /**
   * When set, in-place editing offers @mention autocomplete and shows
   * mentions as display text (@Name) instead of the stored @[Name](id)
   * markup, converting back on save. Without it, the editor opens on the raw
   * stored body.
   */
  mentionCandidates?: MentionCandidate[];
  variant?: "card" | "inline";
  emptyMessage?: string | null;
}

/**
 * Displays a thread of comments with author avatars and timestamps.
 * Editing happens in place, in the same Markdown editor a new comment is
 * written in ({@link CommentInput}): toolbar, preview and @mentions.
 */
export function CommentThread({
  comments,
  onDeleteComment,
  onEditComment,
  onDeleteImage,
  currentUserId,
  mentionNames = [],
  mentionCandidates,
  variant = "card",
  emptyMessage = "No comments yet. Start the discussion!",
}: CommentThreadProps) {
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);

  if (comments.length === 0) {
    if (!emptyMessage) return null;
    return (
      <Text size="sm" className="text-text-muted py-4 text-center">
        {emptyMessage}
      </Text>
    );
  }

  const itemClassName =
    variant === "card"
      ? "group p-3 rounded-lg bg-surface-secondary hover:bg-surface-hover transition-colors"
      : "group px-4 py-3 hover:bg-surface-hover/50 transition-colors";

  // The trailing margin separates the list from a composer in standalone
  // "card" usage; inside ActivityFeed's per-comment Cards ("inline") it only
  // inflates every card's bottom whitespace.
  return (
    <div className={variant === "card" ? "space-y-3 mb-4" : "space-y-3"}>
      {comments.map((comment) => {
        const author = comment.author;
        const colorSeed = getColorSeed(author.name, null);
        const avatarBgColor = !author.image ? getAvatarColor(colorSeed) : undefined;
        const avatarTextColor = avatarBgColor ? getTextColor(avatarBgColor) : "white";
        const initial = getInitial(author.name, null);
        const isOwnComment = currentUserId != null && author.id === currentUserId;
        const isEditing = editingCommentId === comment.id;
        const isEdited =
          comment.updatedAt &&
          new Date(comment.updatedAt).getTime() >
            new Date(comment.createdAt).getTime() + 1000;

        return (
          <div
            key={comment.id}
            className={itemClassName}
          >
            <Group justify="space-between" align="flex-start" wrap="nowrap">
              <Group gap="sm" align="flex-start" wrap="nowrap" className="min-w-0 flex-1">
                <Avatar
                  size="sm"
                  src={author.image}
                  radius="xl"
                  styles={{
                    root: {
                      backgroundColor: avatarBgColor,
                      color: avatarTextColor,
                      fontWeight: 600,
                      fontSize: "12px",
                      flexShrink: 0,
                    },
                  }}
                >
                  {!author.image && initial}
                </Avatar>
                <div className="min-w-0 flex-1">
                  <Group gap="xs" mb={2}>
                    <Text size="sm" fw={500} className="text-text-primary">
                      {author.name ?? "Anonymous"}
                    </Text>
                    {author.isAgent && (
                      <Badge size="xs" variant="light" color="grape">
                        Agent
                      </Badge>
                    )}
                    <Text size="xs" className="text-text-muted">
                      {formatDistanceToNow(new Date(comment.createdAt), {
                        addSuffix: true,
                      })}
                    </Text>
                    {isEdited && (
                      <Text size="xs" className="text-text-muted">
                        (edited)
                      </Text>
                    )}
                  </Group>

                  {isEditing ? (
                    <CommentInput
                      autoFocus
                      mentionCandidates={mentionCandidates}
                      editing={{
                        initialContent: comment.content,
                        onCancel: () => setEditingCommentId(null),
                      }}
                      onSubmit={async (content) => {
                        if (!onEditComment) return;
                        await onEditComment(comment.id, content);
                        setEditingCommentId(null);
                      }}
                    />
                  ) : (
                    <div className="text-sm text-text-secondary">
                      <MarkdownRenderer
                        content={comment.content}
                        variant="compact"
                        mentionNames={mentionNames}
                        onDeleteImage={
                          isOwnComment && onDeleteImage
                            ? (url) => onDeleteImage(comment.id, url)
                            : undefined
                        }
                      />
                    </div>
                  )}
                </div>
              </Group>

              {isOwnComment && !isEditing && (
                <Group gap={4} className="opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0">
                  {onEditComment && (
                    <ActionIcon
                      variant="subtle"
                      color="gray"
                      size="xs"
                      onClick={() => setEditingCommentId(comment.id)}
                      aria-label="Edit comment"
                    >
                      <IconPencil size={14} />
                    </ActionIcon>
                  )}
                  {onDeleteComment && (
                    <ActionIcon
                      variant="subtle"
                      color="red"
                      size="xs"
                      onClick={() => onDeleteComment(comment.id)}
                      aria-label="Delete comment"
                    >
                      <IconTrash size={14} />
                    </ActionIcon>
                  )}
                </Group>
              )}
            </Group>
          </div>
        );
      })}
    </div>
  );
}
