"use client";

import { useState } from "react";
import { Button } from "@mantine/core";
import { format, formatDistanceToNow } from "date-fns";
import { api } from "~/trpc/react";
import { MarkdownInput } from "./shared/MarkdownInput";
import { MarkdownRenderer } from "./shared/MarkdownRenderer";
import {
  PROJECT_UPDATE_HEALTH_LABELS,
  PROJECT_UPDATE_HEALTH_VALUES,
  isProjectUpdateStale,
  type ProjectUpdateHealth,
} from "~/lib/projectUpdate";
import styles from "./ProjectOverview.module.css";

function healthClass(health: string): string {
  switch (health) {
    case "on-track":
      return styles.healthOnTrack!;
    case "at-risk":
      return styles.healthAtRisk!;
    case "off-track":
      return styles.healthOffTrack!;
    default:
      return styles.healthNoUpdate!;
  }
}

function healthLabel(health: string): string {
  return PROJECT_UPDATE_HEALTH_LABELS[health as ProjectUpdateHealth] ?? health;
}

const HEALTH_OPTIONS = PROJECT_UPDATE_HEALTH_VALUES.map((value) => ({
  value,
  label: PROJECT_UPDATE_HEALTH_LABELS[value],
}));

/**
 * The top of the Overview's Status card: the latest posted Project update
 * ("where it stands"), with its author, date and health. Earlier updates sit
 * behind a toggle. People who can edit the project post a new one here;
 * agents post through the API.
 */
export function ProjectStatusUpdate({ projectId }: { projectId: string }) {
  const utils = api.useUtils();
  const { data: updates = [] } = api.projectUpdate.list.useQuery({ projectId });
  const { data: access } = api.project.getMyAccess.useQuery({ projectId });
  const [isComposing, setIsComposing] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const [content, setContent] = useState("");
  const [health, setHealth] = useState<ProjectUpdateHealth>("on-track");

  const addUpdate = api.projectUpdate.add.useMutation({
    onSuccess: async () => {
      setContent("");
      setIsComposing(false);
      await utils.projectUpdate.list.invalidate({ projectId });
    },
  });

  const latest = updates[0];
  const earlier = updates.slice(1);
  const canPost = access?.canEdit ?? false;
  const canSubmit = content.trim().length > 0 && !addUpdate.isPending;
  // A fresh update starts from the health the last one gave: most keep it.
  // Cancel keeps the draft, so a draft reopens with the health picked for it.
  const openComposer = () => {
    const last = PROJECT_UPDATE_HEALTH_VALUES.find((value) => value === latest?.health);
    if (content.trim().length === 0) setHealth(last ?? "on-track");
    setIsComposing(true);
  };
  const submit = () => {
    if (canSubmit) addUpdate.mutate({ projectId, content, health });
  };

  return (
    <div className={styles.statusUpdate}>
      {latest ? (
        <>
          <div className={styles.statusUpdateMeta}>
            <span className={`${styles.healthBadge} ${healthClass(latest.health)}`}>
              {healthLabel(latest.health)}
            </span>
            <span>
              {latest.author.name ?? "Someone"} ·{" "}
              {formatDistanceToNow(new Date(latest.createdAt), { addSuffix: true })}
            </span>
            {isProjectUpdateStale(latest.createdAt, new Date()) && (
              <span className={styles.statusUpdateStale}>May be out of date</span>
            )}
          </div>
          <MarkdownRenderer content={latest.content} variant="compact" />
        </>
      ) : (
        !canPost && <div className={styles.statusUpdateEmpty}>No update posted yet.</div>
      )}

      {isComposing ? (
        // The shortcuts belong to the whole card, so they also work from a health
        // chip, the Preview tab or a footer button. tabIndex lets a click on the
        // card's own space (or on a button in Safari) keep focus inside it, and
        // preventDefault stops the keys from also pressing a focused button.
        <div
          className={styles.statusComposer}
          role="group"
          aria-label="Project update"
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setIsComposing(false);
            }
          }}
        >
          <MarkdownInput
            value={content}
            onChange={(value) => setContent(value)}
            placeholder="Where does this project stand, and what is it waiting on?"
            minRows={3}
            autoFocus
            header={
              <div className={styles.healthPicker} role="radiogroup" aria-label="Health">
                {HEALTH_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={health === option.value}
                    data-health={option.value}
                    className={styles.healthOption}
                    onClick={() => setHealth(option.value)}
                  >
                    <span className={styles.healthDot} aria-hidden />
                    {option.label}
                  </button>
                ))}
              </div>
            }
            hint={
              <>
                <kbd className={styles.kbd}>⌘</kbd> <kbd className={styles.kbd}>↵</kbd> to post ·{" "}
                <kbd className={styles.kbd}>Esc</kbd> to cancel
              </>
            }
            actions={
              <>
                <Button size="xs" variant="subtle" color="gray" onClick={() => setIsComposing(false)}>
                  Cancel
                </Button>
                <Button size="xs" color="brand" loading={addUpdate.isPending} disabled={!canSubmit} onClick={submit}>
                  Post update
                </Button>
              </>
            }
          />
          {addUpdate.error && (
            <div className={styles.statusUpdateStale}>{addUpdate.error.message}</div>
          )}
        </div>
      ) : (
        <>
          {canPost && (
            <button type="button" className={styles.statusPrompt} onClick={openComposer}>
              {latest ? "Post a new update…" : "Where does this project stand? Post an update…"}
            </button>
          )}
          {earlier.length > 0 && (
            <div className={styles.statusUpdateActions}>
              <button
                type="button"
                className={styles.statusToggle}
                aria-expanded={showEarlier}
                onClick={() => setShowEarlier((v) => !v)}
              >
                {showEarlier ? "Hide earlier updates" : `Earlier updates (${earlier.length})`}
              </button>
            </div>
          )}
        </>
      )}

      {showEarlier &&
        earlier.map((update) => (
          <div key={update.id} className={styles.statusUpdateEarlier}>
            <div className={styles.statusUpdateMeta}>
              <span className={`${styles.healthBadge} ${healthClass(update.health)}`}>
                {healthLabel(update.health)}
              </span>
              <span>
                {update.author.name ?? "Someone"} · {format(new Date(update.createdAt), "MMM d, HH:mm")}
              </span>
            </div>
            <MarkdownRenderer content={update.content} variant="compact" />
          </div>
        ))}
    </div>
  );
}
