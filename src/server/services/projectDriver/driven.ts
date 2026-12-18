/**
 * Shared reads of the project driver (feature "Project driver"): which
 * projects one desk drives, and a person's local day.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { format } from "date-fns";
import { toZonedTime, fromZonedTime } from "date-fns-tz";

import { resolveSummaryTimezone } from "~/server/services/notifications/emit/summarySchedule";
import { DRIVER_DESK_SOURCE_TYPE } from "./toggle";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * The projects one desk drives: driver on, turned on by the desk's person,
 * who is still the DRI, in the desk's workspace and active. One definition
 * for the scheduler, the snapshot, the plan and the work tool, so they agree.
 */
export function drivenProjectsWhere(desk: { userId: string; workspaceId: string }): Prisma.ProjectWhereInput {
  return {
    workspaceId: desk.workspaceId,
    driId: desk.userId,
    status: "ACTIVE",
    driver: { enabled: true, enabledById: desk.userId },
  };
}

/** The desk whose standing Action this is, or null when it is not a desk's Action. */
export async function findDeskForAction(db: Db, actionId: string) {
  const action = await db.action.findUnique({
    where: { id: actionId },
    select: { sourceType: true },
  });
  if (action?.sourceType !== DRIVER_DESK_SOURCE_TYPE) return null;
  return db.projectDriverDesk.findUnique({ where: { actionId } });
}

/** A person's time zone and Daily summary settings, as the summary reads them. */
export async function loadDriverSchedule(db: Db, userId: string) {
  const pref = await db.notificationPreference.findFirst({
    where: { userId },
    select: { timezone: true, dailySummaryTime: true, dailySummary: true, enabled: true },
  });
  const user = await db.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  const tz = resolveSummaryTimezone({ timezone: pref?.timezone ?? null, user });
  return {
    tz,
    dailySummaryTime: pref?.dailySummaryTime ?? null,
    dailySummaryOn: Boolean(pref?.enabled && pref.dailySummary),
  };
}

/** The local date "YYYY-MM-DD" of `now` in `tz`. */
export function localDate(now: Date, tz: string): string {
  return format(toZonedTime(now, tz), "yyyy-MM-dd");
}

/** The UTC instant at which the local day `date` ("YYYY-MM-DD") starts in `tz`. */
export function startOfLocalDay(date: string, tz: string): Date {
  return fromZonedTime(`${date}T00:00:00`, tz);
}

/** `date` ("YYYY-MM-DD") plus `days` days, as "YYYY-MM-DD". Calendar arithmetic in UTC. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
