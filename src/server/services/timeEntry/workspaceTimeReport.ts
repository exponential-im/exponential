/**
 * Workspace Time's numbers (`/w/<slug>/time`, owners and admins only): every
 * person's time in one workspace over a range, and the team's total.
 *
 * Each person's figures are exactly what their own `/time` shows with this
 * workspace picked: `computeRangeReport` over ALL their entries with the
 * workspace filter, so a minute they shared with another workspace counts
 * here only for this workspace's share. Only that share leaves this module —
 * nothing about the other workspaces does.
 *
 * Pure: entries in, report out — the service loads the rows.
 */

import type { DayReportEntryInput, DayReportProduct, TimeSplit } from "./dayReport";
import { computeRangeReport, type RangeReportGroupRow } from "./rangeReport";

export interface WorkspaceTimeUser {
  id: string;
  name: string | null;
  image: string | null;
  handle: string | null;
  /** False for someone who logged time here but is no longer a member. Default true. */
  isMember?: boolean;
}

export interface WorkspaceTimePerson {
  userId: string;
  name: string | null;
  image: string | null;
  /** Person page handle, so the row can link by it; null when unset. */
  handle: string | null;
  /** Calendar minutes in this workspace, proposed included (`/time`'s headline). */
  minutes: number;
  /** The same, CONFIRMED entries only. */
  confirmedMinutes: number;
  /** Plain sum of their sessions in this workspace. */
  sessionMinutes: number;
  agentRunMinutes: number;
  /** Days in the range with time still to confirm here. */
  daysWithProposed: number;
  /** Start of their latest entry in this workspace within the range. */
  lastLoggedAt: Date | null;
}

export interface WorkspaceTimeReport {
  rangeStart: Date;
  rangeEnd: Date;
  /** Sum of everyone's `minutes`. */
  minutes: number;
  confirmedMinutes: number;
  /** `minutes - confirmedMinutes`: time waiting for its owner to confirm it. */
  proposedMinutes: number;
  agentRunMinutes: number;
  /**
   * For "N of M people": the workspace's human members, plus anyone listed in
   * `people` who is no longer one, so N never exceeds M.
   */
  memberCount: number;
  /** Largest `minutes` first. */
  people: WorkspaceTimePerson[];
  /** Calendar minutes per Project for the whole team, largest first, at most {@link TOP_PROJECTS}. */
  projects: RangeReportGroupRow[];
}

export const TOP_PROJECTS = 6;

export interface WorkspaceTimeReportInput {
  workspaceId: string;
  /** Every entry of every person below that touches the range, in any workspace. */
  rows: Array<DayReportEntryInput & { userId: string }>;
  products: DayReportProduct[];
  users: WorkspaceTimeUser[];
  boundaries: Date[];
  memberCount: number;
  split?: TimeSplit;
  now?: Date;
}

export function computeWorkspaceTimeReport(input: WorkspaceTimeReportInput): WorkspaceTimeReport {
  const { workspaceId, boundaries, products, split, now } = input;
  const rowsByUser = new Map<string, Array<DayReportEntryInput & { userId: string }>>();
  for (const row of input.rows) {
    const list = rowsByUser.get(row.userId) ?? [];
    list.push(row);
    rowsByUser.set(row.userId, list);
  }

  const projects = new Map<string | null, RangeReportGroupRow>();
  const people: WorkspaceTimePerson[] = [];
  // Agent-run time of people with no time of their own still counts toward
  // the team's agent-run line; they just don't get a row.
  let agentOnlyMinutes = 0;
  let formerMembers = 0;

  for (const user of input.users) {
    const rows = rowsByUser.get(user.id) ?? [];
    const all = computeRangeReport(rows, products, boundaries, { workspaceId, split, now });
    if (all.attentionMinutes === 0 && all.sessionMinutes === 0) {
      agentOnlyMinutes += all.agentRunMinutes;
      continue;
    }
    const confirmed = computeRangeReport(rows, products, boundaries, {
      workspaceId,
      split,
      now,
      confirmedOnly: true,
    });

    for (const p of all.byProject) {
      const row = projects.get(p.id) ?? { id: p.id, name: p.name, minutes: 0 };
      row.minutes += p.minutes;
      projects.set(p.id, row);
    }

    const rangeStart = boundaries[0]!;
    const rangeEnd = boundaries[boundaries.length - 1]!;
    const lastLoggedAt = rows
      .filter((r) => r.workspaceId === workspaceId && r.startedAt >= rangeStart && r.startedAt < rangeEnd)
      .reduce<Date | null>((max, r) => (max === null || r.startedAt > max ? r.startedAt : max), null);

    if (user.isMember === false) formerMembers += 1;
    people.push({
      userId: user.id,
      name: user.name,
      image: user.image,
      handle: user.handle,
      minutes: all.attentionMinutes,
      // Leaving PROPOSED rows out re-splits overlaps, so a confirmed entry
      // here that shared minutes with a proposal elsewhere grows. Clamp, so
      // one person's confirmed time never exceeds their total and their
      // other-workspace proposals can't cancel a teammate's pending time.
      confirmedMinutes: Math.min(confirmed.attentionMinutes, all.attentionMinutes),
      sessionMinutes: all.sessionMinutes,
      agentRunMinutes: all.agentRunMinutes,
      daysWithProposed: all.daysWithProposed,
      lastLoggedAt,
    });
  }

  people.sort(
    (a, b) =>
      b.minutes - a.minutes ||
      b.agentRunMinutes - a.agentRunMinutes ||
      (a.name ?? "").localeCompare(b.name ?? ""),
  );

  const minutes = people.reduce((s, p) => s + p.minutes, 0);
  const confirmedMinutes = people.reduce((s, p) => s + p.confirmedMinutes, 0);
  // Each person's confirmedMinutes <= minutes, so this is the sum of their
  // own pending time.

  return {
    rangeStart: boundaries[0]!,
    rangeEnd: boundaries[boundaries.length - 1]!,
    minutes,
    confirmedMinutes,
    proposedMinutes: minutes - confirmedMinutes,
    agentRunMinutes: people.reduce((s, p) => s + p.agentRunMinutes, agentOnlyMinutes),
    memberCount: input.memberCount + formerMembers,
    people,
    projects: [...projects.values()]
      .filter((p) => p.minutes > 0)
      .sort((a, b) => b.minutes - a.minutes)
      .slice(0, TOP_PROJECTS),
  };
}
