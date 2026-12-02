/**
 * The range report (CONTEXT.md "Attention hours", ticket 1033 icy.mango):
 * the day report's arithmetic run over every day of a range, so Week, a custom
 * range and the Month tab show calendar time a client can be billed for —
 * each minute counted once — instead of the plain sum of parallel sessions.
 *
 * Pure: entries in, report out, like `dayReport.ts`, which does the per-day
 * minute sweep. Days are given as boundaries in the caller's timezone (day i
 * is `[boundaries[i], boundaries[i+1])`), so DST days are 23 or 25 hours long
 * as they really are.
 *
 * With a workspace, every figure is that workspace's SHARE: the sweep runs over
 * all the person's entries and a minute two workspaces share is split between
 * them, so per-workspace totals for a range sum to the all-workspaces total.
 */

import {
  computeDayReport,
  DEFAULT_TIME_SPLIT,
  type DayReportEntryInput,
  type DayReportProduct,
  type TimeSplit,
} from "./dayReport";

/** Longest range one report covers: 400 day boundaries, about 13 months. */
export const MAX_RANGE_BOUNDARIES = 400;

const MANUAL = new Set(["plugin", "manual"]);

export interface RangeReportDay {
  dayStart: Date;
  /** Calendar minutes (the workspace's share when filtered). */
  attentionMinutes: number;
  /** Plain sum of the day's non-agent-run entries. */
  sessionMinutes: number;
  agentRunMinutes: number;
  /** PROPOSED entries on the day, counted before any confirmed-only filter. */
  proposedCount: number;
  /** Overlap-split minutes per Action on the day, for the CSV export. */
  actions: Array<{ actionId: string; minutes: number; sessionMinutes: number }>;
}

export interface RangeReportAction {
  actionId: string;
  name: string;
  workspaceId: string | null;
  /** Overlap-split minutes over the range. */
  minutes: number;
  sessionMinutes: number;
  agentRunMinutes: number;
  productId: string | null;
  productName: string | null;
  projectId: string | null;
  projectName: string | null;
  ticket: { id: string; number: number; shortId: string | null; title: string } | null;
}

export interface RangeReportGroupRow {
  /** Null is "none" (no Project / no workspace). */
  id: string | null;
  name: string | null;
  minutes: number;
}

export interface RangeReport {
  rangeStart: Date;
  rangeEnd: Date;
  workspaceId: string | null;
  confirmedOnly: boolean;
  split: TimeSplit;
  attentionMinutes: number;
  sessionMinutes: number;
  agentRunMinutes: number;
  days: RangeReportDay[];
  /** Workspace shares of the whole range (always all workspaces). */
  byWorkspace: Array<{ workspaceId: string | null; minutes: number; sessionMinutes: number }>;
  byProject: RangeReportGroupRow[];
  byAction: RangeReportAction[];
  /** Days in the range with at least one PROPOSED entry. */
  daysWithProposed: number;
}

export interface RangeReportOptions {
  workspaceId?: string | null;
  /** Count only CONFIRMED entries (what a client is shown). */
  confirmedOnly?: boolean;
  /** How minutes shared by several entries are divided (`dayReport.ts`). */
  split?: TimeSplit;
  now?: Date;
}

export function computeRangeReport(
  rows: DayReportEntryInput[],
  products: DayReportProduct[],
  boundaries: Date[],
  options: RangeReportOptions = {},
): RangeReport {
  if (boundaries.length < 2) throw new Error("A range needs at least two day boundaries");
  const workspaceId = options.workspaceId ?? null;
  const confirmedOnly = options.confirmedOnly ?? false;
  const now = options.now ?? new Date();
  const split = options.split ?? DEFAULT_TIME_SPLIT;
  const counted = confirmedOnly ? rows.filter((r) => r.status === "CONFIRMED") : rows;
  const inScope = (ws: string | null) => workspaceId === null || ws === workspaceId;

  const days: RangeReportDay[] = [];
  const actions = new Map<string, RangeReportAction>();
  const workspaces = new Map<string | null, { workspaceId: string | null; minutes: number; sessionMinutes: number }>();

  for (let i = 0; i < boundaries.length - 1; i++) {
    const dayStart = boundaries[i]!;
    const dayEnd = boundaries[i + 1]!;
    const touches = (r: DayReportEntryInput) =>
      r.startedAt < dayEnd && (r.endedAt === null || r.endedAt > dayStart);
    const dayRows = counted.filter(touches);
    // Earlier entries only judge a Timer that began before the day (never
    // counted), so, as in the service's day report, load them only for such a
    // Timer and only since it began: a long range stays linear.
    const earliestManual = dayRows
      .filter((r) => MANUAL.has(r.source) && r.startedAt < dayStart)
      .reduce<Date | null>((min, r) => (min === null || r.startedAt < min ? r.startedAt : min), null);
    const context =
      earliestManual === null
        ? []
        : counted.filter(
            (r) =>
              r.startedAt < dayStart &&
              !touches(r) &&
              r.endedAt !== null &&
              r.endedAt > earliestManual,
          );
    const report = computeDayReport(dayRows, products, dayStart, dayEnd, now, context, split);

    let attention = 0;
    let session = 0;
    let agentRun = 0;
    for (const ws of report.byWorkspace) {
      const total = workspaces.get(ws.workspaceId) ?? {
        workspaceId: ws.workspaceId,
        minutes: 0,
        sessionMinutes: 0,
      };
      total.minutes += ws.minutes;
      total.sessionMinutes += ws.sessionMinutes;
      workspaces.set(ws.workspaceId, total);
      if (!inScope(ws.workspaceId)) continue;
      attention += ws.minutes;
      session += ws.sessionMinutes;
      agentRun += ws.agentRunMinutes;
    }
    // Unfiltered, the day's own union is exact; summed shares can drift a
    // minute from rounding.
    if (workspaceId === null) attention = report.attentionMinutes;

    const dayActions: RangeReportDay["actions"] = [];
    for (const a of report.byAction) {
      if (!inScope(a.workspaceId)) continue;
      if (a.minutes > 0 || a.sessionMinutes > 0) {
        dayActions.push({ actionId: a.actionId, minutes: a.minutes, sessionMinutes: a.sessionMinutes });
      }
      const total = actions.get(a.actionId) ?? {
        actionId: a.actionId,
        name: a.name,
        workspaceId: a.workspaceId,
        minutes: 0,
        sessionMinutes: 0,
        agentRunMinutes: 0,
        productId: a.productId,
        productName: a.productName,
        projectId: a.projectId,
        projectName: a.projectName,
        ticket: a.ticket,
      };
      total.minutes += a.minutes;
      total.sessionMinutes += a.sessionMinutes;
      total.agentRunMinutes += a.agentRunMinutes;
      actions.set(a.actionId, total);
    }

    days.push({
      dayStart,
      attentionMinutes: attention,
      sessionMinutes: session,
      agentRunMinutes: agentRun,
      proposedCount: rows.filter(
        (r) => r.status === "PROPOSED" && inScope(r.workspaceId) && r.startedAt >= dayStart && r.startedAt < dayEnd,
      ).length,
      actions: dayActions,
    });
  }

  const projects = new Map<string | null, RangeReportGroupRow>();
  for (const a of actions.values()) {
    const row = projects.get(a.projectId) ?? { id: a.projectId, name: a.projectName, minutes: 0 };
    row.minutes += a.minutes;
    projects.set(a.projectId, row);
  }

  return {
    rangeStart: boundaries[0]!,
    rangeEnd: boundaries[boundaries.length - 1]!,
    workspaceId,
    confirmedOnly,
    split,
    attentionMinutes: days.reduce((s, d) => s + d.attentionMinutes, 0),
    sessionMinutes: days.reduce((s, d) => s + d.sessionMinutes, 0),
    agentRunMinutes: days.reduce((s, d) => s + d.agentRunMinutes, 0),
    days,
    byWorkspace: [...workspaces.values()].sort((a, b) => b.minutes - a.minutes),
    byProject: [...projects.values()].sort((a, b) => b.minutes - a.minutes),
    byAction: [...actions.values()]
      .filter((a) => a.minutes > 0 || a.sessionMinutes > 0 || a.agentRunMinutes > 0)
      .sort((a, b) => b.minutes - a.minutes),
    daysWithProposed: days.filter((d) => d.proposedCount > 0).length,
  };
}
