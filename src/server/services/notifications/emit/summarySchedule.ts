import type { PrismaClient } from "@prisma/client";
import { format } from "date-fns";
import { toZonedTime } from "date-fns-tz";
import { getPublicBaseUrlFromEnv } from "~/lib/urls";

/**
 * The two facts the Summary schedule card (Settings → Notifications) and the
 * cron scheduler must agree on. Pure, so the router can import it without
 * pulling in the emit pipeline.
 */

/** Local time a daily digest fires when the user has never picked one. */
export const DEFAULT_SUMMARY_TIME = "09:00";

/** Local time the weekday Shutdown recap fires when the user has never picked one. */
export const DEFAULT_SHUTDOWN_RECAP_TIME = "18:00";

/**
 * The zone a user's summary times are read in. `User.timezone` (Settings →
 * Profile, also set by the calendar timezone checkpoint) is the one place a
 * person tells us where they are, so it wins; the preference row's own
 * `timezone` column predates it and is only ever the "UTC" default now.
 */
export function resolveSummaryTimezone(pref: {
  timezone: string | null;
  user?: { timezone: string | null } | null;
}): string {
  return pref.user?.timezone ?? pref.timezone ?? "UTC";
}

/**
 * The base URL a summary's links use: `NEXTAUTH_URL` without a trailing slash,
 * else the public base URL. Resolved per call so cron and tests see the live
 * environment.
 */
export function summaryBaseUrl(): string {
  const configured = process.env.NEXTAUTH_URL?.trim().replace(/\/+$/, "");
  return configured && configured.length > 0 ? configured : getPublicBaseUrlFromEnv();
}

/**
 * A Summary's dedupe key: one per (kind, period), combined with the user by the
 * (dedupeKey, userId) unique index. The emit writes it and the sent checks
 * read it, so both use this one builder.
 */
export function summaryDedupeKey(kind: string, periodKey: string): string {
  return `summary:${kind}:${periodKey}`;
}

/**
 * When the user's Daily summary for their local day `now` was created, or
 * null when it was not sent.
 */
export async function dailySummarySentAt(db: PrismaClient, userId: string, now: Date, tz: string): Promise<Date | null> {
  const periodKey = format(toZonedTime(now, tz), "yyyy-MM-dd");
  const row = await db.notification.findUnique({
    where: { dedupeKey_userId: { dedupeKey: summaryDedupeKey("daily", periodKey), userId } },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

/**
 * Whether the user's Daily summary for their local day `now` exists already.
 * Read by the summary tick and by a project check that ends after the
 * summary (feature "Project driver"), which then sends its questions alone.
 */
export async function isDailySummarySent(db: PrismaClient, userId: string, now: Date, tz: string): Promise<boolean> {
  return (await dailySummarySentAt(db, userId, now, tz)) !== null;
}

