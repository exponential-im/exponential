"use client";

import { useMemo } from "react";
import { IconFlag, IconFlag3, IconTargetArrow } from "@tabler/icons-react";
import { Tooltip } from "@mantine/core";
import { format } from "date-fns";
import { buildMilestoneTrack, relativeDayLabel, type MilestoneInput } from "~/lib/projectStatus";
import { PROJECT_UPDATE_HEALTH_LABELS, type ProjectUpdateHealth } from "~/lib/projectUpdate";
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

/**
 * The Status card's sense of time: the Project's due date and its goals' due
 * dates on one track from the Project's start, with today marked, then one
 * row per milestone. Replaces the Overview's old Timeline card, whose other
 * content (completed Actions by day) the Status card already shows.
 * Renders nothing when nothing is dated.
 */
export function ProjectMilestones({
  projectStart,
  projectDue,
  goals,
}: Omit<MilestoneInput, "now">) {
  const now = useMemo(() => new Date(), []);
  const track = useMemo(
    () => buildMilestoneTrack({ projectStart, projectDue, goals, now }),
    [projectStart, projectDue, goals, now],
  );
  if (!track) return null;

  return (
    <>
      <div className={styles.statusSubhead}>
        <IconFlag3 size={13} className={styles.sectionTitleIcon} />
        Milestones
        <span className={styles.sectionMeta}>{track.milestones.length}</span>
        <span className={`${styles.sectionMeta} ${styles.statusSubheadEnd}`}>
          Today · {format(now, "MMM d")}
        </span>
      </div>
      <div className={styles.milestones}>
        <div
          className={styles.milestoneTrack}
          role="img"
          aria-label={`Today is ${Math.round(track.todayPct)}% of the way from ${format(track.start, "MMM d")} to ${format(track.end, "MMM d")}`}
        >
          <div className={styles.milestoneTrackFill} style={{ width: `${track.todayPct}%` }} />
          {track.milestones.map((m) => (
            <Tooltip
              key={m.id}
              label={`${m.title} · ${format(m.date, "EEE MMM d")}`}
              withArrow
            >
              <span
                className={`${styles.milestoneTick} ${m.kind === "project-due" ? styles.milestoneTickDue : ""} ${m.isPast ? styles.milestoneTickPast : ""}`}
                style={{ left: `${m.pct}%` }}
              />
            </Tooltip>
          ))}
          <Tooltip label={`Today · ${format(now, "EEE MMM d")}`} withArrow>
            <span className={styles.milestoneToday} style={{ left: `${track.todayPct}%` }} />
          </Tooltip>
        </div>
        <div className={styles.milestoneScale}>
          <span>{format(track.start, "MMM d")}</span>
          <span>{format(track.end, "MMM d")}</span>
        </div>
      </div>
      {track.milestones.map((m) => (
        <div key={m.id} className={`${styles.row} ${m.isPast ? styles.rowPast : ""}`}>
          {m.kind === "goal" ? (
            <IconTargetArrow size={16} className={styles.milestoneIconGoal} />
          ) : (
            <IconFlag size={16} className={styles.milestoneIconDue} />
          )}
          <div className={styles.rowBody}>
            <div className={styles.rowTitle}>{m.title}</div>
            <div className={styles.rowSub}>
              <span>{m.kind === "goal" ? "Goal" : "Due date"}</span>
              <span className={styles.rowDue}>
                {format(m.date, "EEE MMM d")} · {relativeDayLabel(m.date, now)}
              </span>
            </div>
          </div>
          {m.health && (
            <span className={`${styles.healthBadge} ${healthClass(m.health)}`}>
              {PROJECT_UPDATE_HEALTH_LABELS[m.health as ProjectUpdateHealth] ?? "No update"}
            </span>
          )}
        </div>
      ))}
    </>
  );
}
