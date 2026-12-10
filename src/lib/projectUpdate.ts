/**
 * Project update: a short posted status with a health value. The values match
 * a Goal update's, so the two read the same way.
 */

import { differenceInCalendarDays } from "date-fns";

export const PROJECT_UPDATE_HEALTH_VALUES = ["on-track", "at-risk", "off-track"] as const;
export type ProjectUpdateHealth = (typeof PROJECT_UPDATE_HEALTH_VALUES)[number];

export const PROJECT_UPDATE_HEALTH_LABELS: Record<ProjectUpdateHealth, string> = {
  "on-track": "On track",
  "at-risk": "At risk",
  "off-track": "Off track",
};

/** After this many days the card marks an update "may be out of date". */
export const PROJECT_UPDATE_STALE_AFTER_DAYS = 7;

export function isProjectUpdateStale(createdAt: Date | string, now: Date): boolean {
  return differenceInCalendarDays(now, new Date(createdAt)) > PROJECT_UPDATE_STALE_AFTER_DAYS;
}
