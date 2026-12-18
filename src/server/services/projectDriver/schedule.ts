/**
 * The morning project check's schedule (feature "Project driver", Agent PRD
 * D3/D4). Called from `/api/cron/process-notifications` every two minutes,
 * before the summaries.
 *
 * Each desk (one person, one workspace) with at least one driven project
 * starts one check on a local weekday, between 60 and 30 minutes before the
 * person's Daily summary time. The claim is a guarded `updateMany` on
 * `lastCheckDate`, as `runDueScheduledAutomations` claims a period: two
 * concurrent ticks cannot both start a check, and a second tick on the same
 * day starts none.
 */

import type { PrismaClient } from "@prisma/client";
import { getDay, getHours, getMinutes } from "date-fns";
import { toZonedTime } from "date-fns-tz";

import { isAiConfigured } from "~/server/services/ai/requireAi";
import { startDriverCheckRun, type QueuedRun } from "~/server/services/agentRuns/enqueue";
import { resolveAssistantForUser } from "~/server/services/assistant/resolveAssistant";
import {
  DEFAULT_SUMMARY_TIME,
  resolveSummaryTimezone,
} from "~/server/services/notifications/emit/summarySchedule";
import { localDate } from "./driven";

/** The check starts this many minutes before the summary time, at the earliest… */
export const CHECK_WINDOW_START_MIN = 60;
/** …and at the latest this many minutes before it. */
export const CHECK_WINDOW_END_MIN = 30;

/**
 * True when `now` is a local weekday in `tz` and inside the check window
 * before `summaryTime` ("HH:mm"). A summary time before 01:00 clamps the
 * window at local midnight.
 */
export function isCheckDue(now: Date, tz: string, summaryTime: string | null): boolean {
  const local = toZonedTime(now, tz);
  const day = getDay(local);
  if (day < 1 || day > 5) return false;
  const [h, m] = (summaryTime ?? DEFAULT_SUMMARY_TIME).split(":").map(Number);
  if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) return false;
  const target = h * 60 + m;
  const minutes = getHours(local) * 60 + getMinutes(local);
  const start = Math.max(0, target - CHECK_WINDOW_START_MIN);
  const end = Math.max(start + (CHECK_WINDOW_START_MIN - CHECK_WINDOW_END_MIN), target - CHECK_WINDOW_END_MIN);
  return minutes >= start && minutes < end;
}

/**
 * Hooks for a check about to start. `beforeStart` returns false to hold the
 * check (the allowance gate, Agent PRD D4); the claim is then not taken.
 */
export interface StartDueChecksOptions {
  beforeStart?: (desk: { id: string; userId: string; workspaceId: string }) => Promise<boolean>;
}

export interface StartDueChecksResult {
  started: QueuedRun[];
  /** Desks a concurrent tick (or an earlier one today) already claimed. */
  skipped: string[];
  /** Desks held by `beforeStart`. */
  held: string[];
}

/** Start every project check that is due at `now`. */
export async function startDueChecks(
  db: PrismaClient,
  now: Date = new Date(),
  options: StartDueChecksOptions = {},
): Promise<StartDueChecksResult> {
  const result: StartDueChecksResult = { started: [], skipped: [], held: [] };
  // No hosted Assistant on this install: a check would wait QUEUED forever.
  if (!isAiConfigured("assistant")) return result;

  // Desks with at least one driven project (`drivenProjectsWhere`, per desk).
  const drivers = await db.projectDriver.findMany({
    where: { enabled: true, project: { status: "ACTIVE", workspaceId: { not: null } } },
    select: { enabledById: true, project: { select: { driId: true, workspaceId: true } } },
  });
  const pairs = new Map<string, { userId: string; workspaceId: string }>();
  for (const d of drivers) {
    if (d.project.driId !== d.enabledById || !d.project.workspaceId) continue;
    pairs.set(`${d.enabledById}:${d.project.workspaceId}`, {
      userId: d.enabledById,
      workspaceId: d.project.workspaceId,
    });
  }
  if (pairs.size === 0) return result;

  const desks = await db.projectDriverDesk.findMany({
    where: { OR: [...pairs.values()] },
    select: { id: true, userId: true, workspaceId: true, actionId: true, lastCheckDate: true },
  });
  const userIds = [...new Set(desks.map((d) => d.userId))];
  const prefs = await db.notificationPreference.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, timezone: true, dailySummaryTime: true },
  });
  const users = await db.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, timezone: true },
  });
  const prefByUser = new Map(prefs.map((p) => [p.userId, p]));
  const tzByUser = new Map(users.map((u) => [u.id, u.timezone]));

  for (const desk of desks) {
    const pref = prefByUser.get(desk.userId);
    const tz = resolveSummaryTimezone({
      timezone: pref?.timezone ?? null,
      user: { timezone: tzByUser.get(desk.userId) ?? null },
    });
    if (!isCheckDue(now, tz, pref?.dailySummaryTime ?? null)) continue;
    const today = localDate(now, tz);
    if (desk.lastCheckDate === today) continue;

    const assistant = await resolveAssistantForUser(db, desk.userId);
    if (!assistant) continue;

    if (options.beforeStart && !(await options.beforeStart(desk))) {
      result.held.push(desk.id);
      continue;
    }

    const claim = await db.projectDriverDesk.updateMany({
      where: { id: desk.id, OR: [{ lastCheckDate: null }, { lastCheckDate: { not: today } }] },
      data: { lastCheckDate: today },
    });
    if (claim.count !== 1) {
      result.skipped.push(desk.id);
      continue;
    }
    const run = await startDriverCheckRun(db, {
      actionId: desk.actionId,
      agentId: assistant.externalAgentId,
      requestedById: desk.userId,
    });
    if (run) result.started.push(run);
  }
  return result;
}
