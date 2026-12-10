"use client";

import { useState } from "react";
import { Button, SegmentedControl } from "@mantine/core";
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
        <div className={styles.statusUpdateEmpty}>
          No update posted yet. Say in a sentence or two where this project stands.
        </div>
      )}

      {isComposing ? (
        <div className={styles.statusUpdateComposer}>
          <SegmentedControl
            size="xs"
            data={HEALTH_OPTIONS}
            value={health}
            onChange={(value) => setHealth(value as ProjectUpdateHealth)}
            aria-label="Health"
          />
          <MarkdownInput
            value={content}
            onChange={(value) => setContent(value)}
            placeholder="Where does this project stand, and what is it waiting on?"
            minRows={2}
            autoFocus
          />
          <div className={styles.statusUpdateActions}>
            <Button
              size="xs"
              loading={addUpdate.isPending}
              disabled={content.trim().length === 0}
              onClick={() => addUpdate.mutate({ projectId, content, health })}
            >
              Post update
            </Button>
            <Button size="xs" variant="subtle" onClick={() => setIsComposing(false)}>
              Cancel
            </Button>
          </div>
          {addUpdate.error && (
            <div className={styles.statusUpdateStale}>{addUpdate.error.message}</div>
          )}
        </div>
      ) : (
        <div className={styles.statusUpdateActions}>
          {canPost && (
            <button type="button" className={styles.statusToggle} onClick={() => setIsComposing(true)}>
              Post an update
            </button>
          )}
          {earlier.length > 0 && (
            <button
              type="button"
              className={styles.statusToggle}
              aria-expanded={showEarlier}
              onClick={() => setShowEarlier((v) => !v)}
            >
              {showEarlier ? "Hide earlier updates" : `Earlier updates (${earlier.length})`}
            </button>
          )}
        </div>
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
