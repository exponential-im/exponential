import { type Prisma, type PrismaClient, type ActionStatus } from "@prisma/client";
import { isOpenBlocker } from "~/lib/actions/blocked";
import { db } from "~/server/db";
import {
  resolveGithubIdentities,
  resolveGithubLogins,
  type GithubLoginSource,
} from "~/server/services/github/memberLogins";
import {
  computeDeliveryFlow,
  flowWindowStart,
  completedInWindowIds,
  statusMovesFromEvents,
  type DeliveryFlowResult,
  type DeliveryFlowTicket,
  type StatusMove,
} from "~/server/services/deliveryFlow";
import {
  computeLabelBreakdown,
  computeLabelTrend,
  WORKED_TICKET_STATUSES,
  type BreakdownTicket,
  type LabelBreakdownResult,
  type LabelTrendPoint,
} from "~/server/services/labelBreakdown";
import { ticketDisplayId, ticketUrlId } from "~/lib/fun-ids";
import { PILLAR_CATEGORY } from "~/types/tag";
import { effortToLabel, type EffortUnit } from "~/types/effort";
import { findErrolId } from "~/server/services/sentry/errol";
import {
  bugsWithLabel,
  computeBugBacklog,
  computeBugFlow,
  type BugFlowReport,
} from "~/server/services/bugFlow";

export interface SprintMetricsResult {
  sprintId: string;
  sprintName: string;
  startDate: Date | null;
  endDate: Date | null;
  // Velocity
  plannedEffort: number;
  completedEffort: number;
  velocity: number;
  // Throughput
  plannedActions: number;
  completedActions: number;
  addedActions: number; // scope creep
  // Kanban counts
  kanbanCounts: Record<string, number>;
  // Completion
  completionRate: number;
}

export interface BurndownPoint {
  date: Date;
  remainingEffort: number;
  idealRemaining: number;
  completedEffort: number;
}

export interface RiskSignal {
  type: string;
  severity: "low" | "medium" | "high" | "critical";
  message: string;
  actionIds?: string[];
}

export interface DailySnapshotResult {
  snapshotId: string;
  date: Date;
  kanbanCounts: Record<string, number>;
  actionsCompleted: number;
}

/**
 * Cycle metrics computed over the cycle's **Tickets** (`Ticket.cycleId`) — the
 * entity the product workflow actually tracks cycle work with. Distinct from
 * the Action-based {@link SprintMetricsResult} the Mastra PM agent reads; see
 * ADR-0047 for why the Metrics page is Ticket-based.
 */
export interface CycleTicketMetricsResult {
  cycleId: string;
  cycleName: string;
  startDate: Date | null;
  endDate: Date | null;
  totalTickets: number;
  /** Tickets in a completed state ({@link COMPLETED_TICKET_STATUSES}). */
  completedTickets: number;
  /** Summed `Ticket.points` for completed tickets (points are optional/sparse). */
  completedPoints: number;
  totalPoints: number;
  /** completedTickets / totalTickets, as a percentage. */
  completionRate: number;
  /** Count of tickets by `TicketStatus`. */
  statusCounts: Record<string, number>;
  /**
   * Untracked work (Daily worklog V4): CONFIRMED time entries in the cycle's
   * workspace and window whose Action has no Ticket — shipped work nobody
   * filed. Computed on request, never stored (ADR-0047). Zero when the cycle
   * has no dates.
   */
  untrackedWorkEntries: number;
  untrackedWorkMinutes: number;
}

export interface CycleSummary {
  id: string;
  name: string;
  status: string; // ListStatus (ACTIVE / COMPLETED / PLANNED / …)
  startDate: Date | null;
  endDate: Date | null;
}

export interface CycleVelocityPoint {
  cycleId: string;
  cycleName: string;
  endDate: Date | null;
  completedTickets: number;
  completedPoints: number;
  completionRate: number;
}

/**
 * Ticket statuses that count as delivered work for velocity/completion.
 * Both are terminal/shipped states in the product workflow.
 */
const COMPLETED_TICKET_STATUSES = new Set<string>(["DONE", "DEPLOYED"]);

export interface PrTurnaroundResult {
  /** PRs merged within the cycle window (deduped by repo + PR number). */
  mergedPrCount: number;
  /** Avg opened→merged time in hours, over PRs with a known opened event. Null when none are measurable. */
  avgHours: number | null;
  /** Median opened→merged time in hours. Null when none are measurable. */
  medianHours: number | null;
}

/**
 * One cycle's roll-up in the all-cycles view: the same Ticket-based numbers as
 * {@link CycleTicketMetricsResult}, plus that cycle's merged-PR turnaround, so
 * a single request can plot every metric against every cycle.
 */
export interface CycleMetricsPoint {
  cycleId: string;
  cycleName: string;
  status: string; // ListStatus (ACTIVE / COMPLETED / PLANNED / …)
  startDate: Date | null;
  endDate: Date | null;
  totalTickets: number;
  completedTickets: number;
  completedPoints: number;
  totalPoints: number;
  completionRate: number;
  mergedPrCount: number;
  /** Avg opened→merged hours for PRs merged in this cycle's window. */
  avgPrHours: number | null;
}

/**
 * Workspace-wide metrics across **all** cycles: the summed/overall figures for
 * the headline, plus the per-cycle series behind them.
 */
export interface AllCyclesMetricsResult {
  /** Number of cycles in the series (i.e. cycles that hold at least one ticket). */
  cycleCount: number;
  totalTickets: number;
  completedTickets: number;
  completedPoints: number;
  totalPoints: number;
  /** Overall completedTickets / totalTickets, as a percentage. */
  completionRate: number;
  /** PRs merged inside any cycle window, deduped across overlapping windows. */
  mergedPrCount: number;
  avgPrHours: number | null;
  medianPrHours: number | null;
  /** Chronological, oldest → newest, for the trend chart. */
  cycles: CycleMetricsPoint[];
}

/**
 * Narrows the Metrics page to some workspace members. A Ticket counts toward
 * the member it's **assigned** to; a PR/commit toward the member whose GitHub
 * login authored it (see `resolveGithubLogins`); a time entry toward the
 * member who logged it. Absent or empty `memberIds` means the whole workspace.
 *
 * `excludeMachineFiled` leaves out every ticket the Errol system user created
 * (alerts and error reports filed by an integration), and the time logged on
 * those tickets. It is the page-wide switch of ADR-0047; off means every
 * number is computed exactly as before the switch existed.
 */
export interface MetricsMemberFilter {
  memberIds?: string[];
  excludeMachineFiled?: boolean;
}

/** What the machine-filed switch leaves out over the trailing window. */
export interface MachineFiledSummary {
  weeks: number;
  /** Machine-filed tickets created or completed in the window. */
  tickets: number;
  /** Of those, created in the window. */
  created: number;
  /** Of those, completed in the window (same dating as Delivery flow). */
  completed: number;
}

/** One person's contribution over the chosen cycle(s). */
export interface ContributorRow {
  /** Null for the "Unassigned" row (tickets with no assignee). */
  userId: string | null;
  name: string | null;
  email: string | null;
  image: string | null;
  /** False for an assignee/time-logger who is no longer a workspace member. */
  isMember: boolean;
  /**
   * Whether a GitHub login is known. Without one, commits read as 0 and PRs
   * count only through Tickets that link them.
   */
  githubLinked: boolean;
  /** The login PRs/commits are matched on, when known. */
  githubLogin: string | null;
  /**
   * `account`: the member's own connected GitHub (verified, not editable here).
   * `workspace`: set by a workspace admin. Null when no login is known.
   */
  githubLoginSource: GithubLoginSource | null;
  assignedTickets: number;
  completedTickets: number;
  completedPoints: number;
  totalPoints: number;
  /**
   * PRs merged inside the cycle window(s), deduped by repo + PR number. By
   * author login, else by the assignee of the Ticket that links the PR.
   */
  mergedPrs: number;
  /** Commits pushed inside the cycle window(s), deduped by SHA. */
  commits: number;
  /** CONFIRMED time logged inside the cycle window(s), in minutes. */
  minutesLogged: number;
}

export interface ContributionsResult {
  /** Sorted by completed tickets, then points, then name; Unassigned last. */
  rows: ContributorRow[];
}

/** A merged PR with its opened→merged duration, when measurable. */
interface MergedPrDuration {
  /** `${repoFullName}#${prNumber}` — the dedup key. */
  key: string;
  mergedAt: Date;
  /** Lowercased GitHub login of the PR author, when recorded. */
  author: string | null;
  /** Null when no `opened` event was captured for the PR. */
  hours: number | null;
}

export interface VelocityHistoryPoint {
  sprintId: string;
  sprintName: string;
  endDate: Date | null;
  // Velocity, reported as both a count (headline) and points, consistent
  // with the active-cycle metrics.
  completedActions: number;
  completedEffort: number;
  velocity: number; // = completedEffort (points); kept for agent compatibility
  completionRate: number;
}

const KANBAN_STATUSES: ActionStatus[] = [
  "BACKLOG",
  "TODO",
  "IN_PROGRESS",
  "IN_REVIEW",
  "DONE",
  "CANCELLED",
];

/** Cycles shown in the line view of "Where the work goes". */
const LABEL_TREND_CYCLES = 12;

/**
 * Most-recent-first cycle order: dated cycles by `startDate` (undated ones
 * last — Postgres puts NULLs first on DESC otherwise), then `createdAt`, then
 * `id` so ties can't come back in query-plan order. Shared by
 * {@link SprintAnalyticsService.getActiveSprint} and
 * {@link SprintAnalyticsService.getWorkspaceCycles} so the Metrics page's
 * default cycle and the server's no-`cycleId` fallback are the same cycle, and
 * by {@link SprintAnalyticsService.getLabelTrend} to pick the recent cycles.
 */
const RECENT_CYCLE_ORDER = [
  { startDate: { sort: "desc", nulls: "last" } },
  { createdAt: "desc" },
  { id: "desc" },
] satisfies Prisma.ListOrderByWithRelationInput[];

/**
 * Reduce a set of merged PRs to count + avg/median turnaround. PRs without a
 * measurable duration still count toward `mergedPrCount`; avg/median stay null
 * when none are measurable (no NaN from an empty average).
 */
function summarizePrDurations(prs: MergedPrDuration[]): PrTurnaroundResult {
  const durations = prs
    .map((pr) => pr.hours)
    .filter((h): h is number => h != null);

  if (durations.length === 0) {
    return { mergedPrCount: prs.length, avgHours: null, medianHours: null };
  }

  const avgHours = durations.reduce((sum, h) => sum + h, 0) / durations.length;

  const sorted = [...durations].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianHours =
    sorted.length % 2 === 0
      ? (sorted[mid - 1]! + sorted[mid]!) / 2
      : sorted[mid]!;

  return { mergedPrCount: prs.length, avgHours, medianHours };
}

/** The filter's member ids, or null when the filter is off (absent/empty). */
function filterMemberIds(filter?: MetricsMemberFilter): string[] | null {
  return filter?.memberIds?.length ? filter.memberIds : null;
}

interface TimeWindow {
  start: Date;
  end: Date;
}

/** The dated cycles' windows. Undated cycles have no window to fall in. */
function cycleWindows(
  cycles: { startDate: Date | null; endDate: Date | null }[],
): TimeWindow[] {
  return cycles.flatMap((c) =>
    c.startDate && c.endDate ? [{ start: c.startDate, end: c.endDate }] : [],
  );
}

/** The single span covering every window, or null when there are none. */
function unionOf(windows: TimeWindow[]): TimeWindow | null {
  if (windows.length === 0) return null;
  return {
    start: new Date(Math.min(...windows.map((w) => w.start.getTime()))),
    end: new Date(Math.max(...windows.map((w) => w.end.getTime()))),
  };
}

/**
 * Whether `at` falls in any window. PR merges use an inclusive end (as
 * `getPrTurnaround`); time entries an exclusive one (as untracked work).
 */
function inAnyWindow(
  at: Date,
  windows: TimeWindow[],
  opts?: { endExclusive?: boolean },
): boolean {
  return windows.some(
    (w) => at >= w.start && (opts?.endExclusive ? at < w.end : at <= w.end),
  );
}

export class SprintAnalyticsService {
  constructor(private prisma: PrismaClient) {}

  /**
   * Lowercased GitHub logins of the filtered members, or null when the filter
   * is off. A filtered member with no linked GitHub contributes no login, so
   * their PRs are (honestly) not counted rather than guessed.
   */
  private async filterLogins(
    workspaceId: string,
    filter?: MetricsMemberFilter,
  ): Promise<Set<string> | null> {
    const memberIds = filterMemberIds(filter);
    if (!memberIds) return null;
    const logins = await resolveGithubLogins(this.prisma, workspaceId, memberIds);
    return new Set([...logins.values()].map((l) => l.toLowerCase()));
  }

  /**
   * Errol's user id when the machine-filed switch is on, else null. Null also
   * when Errol does not exist yet: nothing was machine-filed, so there is
   * nothing to leave out. Off costs no query.
   */
  private async machineAuthorId(filter?: MetricsMemberFilter): Promise<string | null> {
    return filter?.excludeMachineFiled ? findErrolId(this.prisma) : null;
  }

  /**
   * Get metrics for an active sprint (List with type=SPRINT).
   */
  async getSprintMetrics(listId: string): Promise<SprintMetricsResult> {
    const list = await this.prisma.list.findUniqueOrThrow({
      where: { id: listId },
      include: {
        actions: {
          include: {
            action: {
              select: {
                id: true,
                kanbanStatus: true,
                effortEstimate: true,
              },
            },
          },
        },
      },
    });

    // Map list-action entries to include both the action data and the list-join createdAt
    const actionEntries = list.actions.map((al) => ({
      ...al.action,
      addedToListAt: al.createdAt,
    }));

    const kanbanCounts: Record<string, number> = {};
    for (const status of KANBAN_STATUSES) {
      kanbanCounts[status] = actionEntries.filter(
        (a) => a.kanbanStatus === status,
      ).length;
    }

    const totalEffort = actionEntries.reduce(
      (sum: number, a) => sum + (a.effortEstimate ?? 0),
      0,
    );
    const completedEffort = actionEntries
      .filter((a) => a.kanbanStatus === "DONE")
      .reduce((sum: number, a) => sum + (a.effortEstimate ?? 0), 0);

    const completedActions = actionEntries.filter(
      (a) => a.kanbanStatus === "DONE",
    ).length;

    // Scope creep: actions added to the list after sprint start date
    let addedActions = 0;
    if (list.startDate) {
      addedActions = actionEntries.filter(
        (a) => a.addedToListAt > list.startDate!,
      ).length;
    }

    const plannedActions = actionEntries.length - addedActions;
    const completionRate =
      plannedActions > 0
        ? (completedActions / plannedActions) * 100
        : 0;

    return {
      sprintId: list.id,
      sprintName: list.name,
      startDate: list.startDate,
      endDate: list.endDate,
      plannedEffort: totalEffort - actionEntries
        .filter((a) => list.startDate && a.addedToListAt > list.startDate)
        .reduce((sum: number, a) => sum + (a.effortEstimate ?? 0), 0),
      completedEffort,
      velocity: completedEffort,
      plannedActions,
      completedActions,
      addedActions,
      kanbanCounts,
      completionRate,
    };
  }

  /**
   * Get burndown data from sprint snapshots.
   */
  async getBurndownData(listId: string): Promise<BurndownPoint[]> {
    const list = await this.prisma.list.findUniqueOrThrow({
      where: { id: listId },
      select: { startDate: true, endDate: true },
    });

    const snapshots = await this.prisma.sprintSnapshot.findMany({
      where: { listId },
      orderBy: { snapshotDate: "asc" },
    });

    if (snapshots.length === 0 || !list.startDate || !list.endDate) {
      return [];
    }

    const totalDays = Math.ceil(
      (list.endDate.getTime() - list.startDate.getTime()) / (1000 * 60 * 60 * 24),
    );
    const firstSnapshot = snapshots[0]!;
    const initialEffort = firstSnapshot.totalEffort;

    return snapshots.map((snap) => {
      const dayIndex = Math.ceil(
        (snap.snapshotDate.getTime() - list.startDate!.getTime()) / (1000 * 60 * 60 * 24),
      );
      const idealRemaining =
        totalDays > 0
          ? initialEffort * (1 - dayIndex / totalDays)
          : 0;

      return {
        date: snap.snapshotDate,
        remainingEffort: snap.totalEffort - snap.completedEffort,
        idealRemaining: Math.max(0, idealRemaining),
        completedEffort: snap.completedEffort,
      };
    });
  }

  /**
   * Detect risk signals for a sprint.
   */
  async detectRiskSignals(listId: string): Promise<RiskSignal[]> {
    const signals: RiskSignal[] = [];
    const metrics = await this.getSprintMetrics(listId);

    // Scope creep: >20% of actions added after sprint start
    if (metrics.plannedActions > 0) {
      const creepRate = metrics.addedActions / (metrics.plannedActions + metrics.addedActions);
      if (creepRate > 0.2) {
        signals.push({
          type: "scope_creep",
          severity: creepRate > 0.4 ? "high" : "medium",
          message: `${metrics.addedActions} actions (${Math.round(creepRate * 100)}%) added after sprint start`,
        });
      }
    }

    // Stale items: IN_PROGRESS for 3+ days with no status change
    const threeDaysAgo = new Date();
    threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);

    const list = await this.prisma.list.findUniqueOrThrow({
      where: { id: listId },
      include: {
        actions: {
          include: {
            action: {
              select: {
                id: true,
                name: true,
                kanbanStatus: true,
                dueDate: true,
                depsOut: { select: { dependsOn: { select: { status: true } } } },
                statusChanges: {
                  orderBy: { changedAt: "desc" },
                  take: 1,
                },
              },
            },
          },
        },
      },
    });

    const staleActions = list.actions
      .map((al) => al.action)
      .filter((a) => {
        if (a.kanbanStatus !== "IN_PROGRESS") return false;
        const lastChange = a.statusChanges[0];
        if (!lastChange) return true; // No recorded change = potentially stale
        return lastChange.changedAt < threeDaysAgo;
      });

    if (staleActions.length > 0) {
      signals.push({
        type: "stale_items",
        severity: staleActions.length > 3 ? "high" : "medium",
        message: `${staleActions.length} action(s) stuck in IN_PROGRESS for 3+ days`,
        actionIds: staleActions.map((a) => a.id),
      });
    }

    // Overdue: actions past due date
    const now = new Date();
    const overdueActions = list.actions
      .map((al) => al.action)
      .filter((a) => {
        return a.kanbanStatus !== "DONE" && a.kanbanStatus !== "CANCELLED" && a.dueDate != null && a.dueDate < now;
      });

    if (overdueActions.length > 0) {
      signals.push({
        type: "overdue",
        severity: overdueActions.length > 5 ? "high" : "medium",
        message: `${overdueActions.length} action(s) are past their due date`,
        actionIds: overdueActions.map((a) => a.id),
      });
    }

    // Blocked items
    const blockedActions = list.actions
      .map((al) => al.action)
      .filter((a) => {
        return a.kanbanStatus !== "DONE" && a.kanbanStatus !== "CANCELLED" && a.depsOut.some(isOpenBlocker);
      });

    if (blockedActions.length > 0) {
      signals.push({
        type: "blocked",
        severity: blockedActions.length > 3 ? "high" : "medium",
        message: `${blockedActions.length} action(s) are blocked by dependencies`,
        actionIds: blockedActions.map((a) => a.id),
      });
    }

    // Low completion rate with sprint > 50% elapsed
    if (metrics.startDate && metrics.endDate) {
      const totalDuration = metrics.endDate.getTime() - metrics.startDate.getTime();
      const elapsed = now.getTime() - metrics.startDate.getTime();
      const percentElapsed = elapsed / totalDuration;

      if (percentElapsed > 0.5 && metrics.completionRate < 30) {
        signals.push({
          type: "velocity_drop",
          severity: "high",
          message: `Sprint is ${Math.round(percentElapsed * 100)}% elapsed but only ${Math.round(metrics.completionRate)}% complete`,
        });
      }
    }

    return signals;
  }

  /**
   * Capture a daily snapshot of the sprint for burndown tracking.
   */
  async captureDailySnapshot(listId: string): Promise<DailySnapshotResult> {
    const metrics = await this.getSprintMetrics(listId);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Commits pushed today (one push row per commit)
    const githubActivity = await this.prisma.gitHubActivity.count({
      where: {
        eventType: "push",
        eventTimestamp: { gte: today },
      },
    });

    const prActivity = await this.prisma.gitHubActivity.findMany({
      where: {
        eventType: "pull_request",
        eventAction: { in: ["opened", "closed"] },
        eventTimestamp: { gte: today },
      },
      select: {
        eventAction: true,
        prMergedAt: true,
        prNumber: true,
        repoFullName: true,
      },
    });

    // Counted per PR, not per row: a PR can be closed more than once (closed,
    // reopened, then merged), and each close is its own row. Merged PRs come
    // as "closed" with merged_at set; a close without it is not a merge.
    const distinctPrs = (rows: typeof prActivity) =>
      new Set(rows.map((p) => `${p.repoFullName}#${p.prNumber}`)).size;
    const prsOpened = distinctPrs(
      prActivity.filter((p) => p.eventAction === "opened"),
    );
    const prsMerged = distinctPrs(
      prActivity.filter((p) => p.eventAction === "closed" && p.prMergedAt),
    );

    const reviewCount = await this.prisma.gitHubActivity.count({
      where: {
        eventType: "pull_request_review",
        eventTimestamp: { gte: today },
      },
    });

    const counts = metrics.kanbanCounts;
    const snapshotData = {
      backlogCount: counts.BACKLOG ?? 0,
      todoCount: counts.TODO ?? 0,
      inProgressCount: counts.IN_PROGRESS ?? 0,
      inReviewCount: counts.IN_REVIEW ?? 0,
      doneCount: counts.DONE ?? 0,
      cancelledCount: counts.CANCELLED ?? 0,
      totalEffort: metrics.plannedEffort + metrics.completedEffort,
      completedEffort: metrics.completedEffort,
      actionsCompleted: metrics.completedActions,
      commitsCount: githubActivity,
      prsOpened,
      prsMerged,
      prsReviewed: reviewCount,
    };

    const snapshot = await this.prisma.sprintSnapshot.upsert({
      where: {
        listId_snapshotDate: {
          listId,
          snapshotDate: today,
        },
      },
      create: {
        listId,
        snapshotDate: today,
        addedEffort: 0,
        ...snapshotData,
      },
      update: snapshotData,
    });

    return {
      snapshotId: snapshot.id,
      date: snapshot.snapshotDate,
      kanbanCounts: metrics.kanbanCounts,
      actionsCompleted: metrics.completedActions,
    };
  }

  /**
   * Get the workspace's current active cycle.
   *
   * Cycles are product-scoped (`List.productId`), so a workspace routinely
   * has several ACTIVE ones — one per product, plus legacy workspace-shared
   * cycles with no product. This picks the most recently started of them,
   * preferring dated cycles over undated ones (see {@link RECENT_CYCLE_ORDER}).
   * Callers that need a specific product's cycle should query for it directly.
   */
  async getActiveSprint(workspaceId: string): Promise<{
    id: string;
    name: string;
    startDate: Date | null;
    endDate: Date | null;
    actionCount: number;
  } | null> {
    const sprint = await this.prisma.list.findFirst({
      where: {
        workspaceId,
        listType: "SPRINT",
        status: "ACTIVE",
      },
      orderBy: RECENT_CYCLE_ORDER,
      include: {
        _count: { select: { actions: true } },
      },
    });

    if (!sprint) return null;

    return {
      id: sprint.id,
      name: sprint.name,
      startDate: sprint.startDate,
      endDate: sprint.endDate,
      actionCount: sprint._count.actions,
    };
  }

  /**
   * Get velocity history across recent completed sprints for trend analysis.
   *
   * Each cycle is **recomputed live** from its actions' current (final)
   * kanbanStatus — the same computation as {@link getSprintMetrics} — rather
   * than reading the dormant, never-written `SprintMetrics` rows (which made
   * this method return all-zeros in practice). A completed cycle's actions are
   * effectively immutable, so a live recompute is accurate and needs no stored
   * snapshot. No `SprintMetrics` row is written and no cron is introduced.
   * See ADR-0047.
   *
   * Returned most-recent-first (by `endDate` desc).
   */
  async getVelocityHistory(
    workspaceId: string,
    count = 5,
  ): Promise<VelocityHistoryPoint[]> {
    const completedSprints = await this.prisma.list.findMany({
      where: {
        workspaceId,
        listType: "SPRINT",
        status: "COMPLETED",
      },
      orderBy: { endDate: "desc" },
      take: count,
      select: { id: true },
    });

    const metrics = await Promise.all(
      completedSprints.map((sprint) => this.getSprintMetrics(sprint.id)),
    );

    return metrics.map((m) => ({
      sprintId: m.sprintId,
      sprintName: m.sprintName,
      endDate: m.endDate,
      completedActions: m.completedActions,
      completedEffort: m.completedEffort,
      velocity: m.velocity,
      completionRate: m.completionRate,
    }));
  }

  /**
   * Merged-PR turnaround for a cycle: average (and median) opened→merged time
   * for PRs merged within the cycle's [startDate, endDate] window.
   *
   * Computed **live** from the webhook-fed `GitHubActivity` event log — a PR's
   * `opened`-event `eventTimestamp` joined to its `prMergedAt`. Nothing is
   * persisted; `SprintMetrics.avgPrTurnaround` stays dormant per ADR-0047.
   * Merged-PR turnaround only (no open-PR-age panel).
   *
   * Returns zeros/nulls gracefully when the cycle has no window or no merged
   * PRs (no NaN from an empty average).
   */
  async getPrTurnaround(
    listId: string,
    filter?: MetricsMemberFilter,
  ): Promise<PrTurnaroundResult> {
    const empty: PrTurnaroundResult = {
      mergedPrCount: 0,
      avgHours: null,
      medianHours: null,
    };

    const list = await this.prisma.list.findUniqueOrThrow({
      where: { id: listId },
      select: { startDate: true, endDate: true, workspaceId: true },
    });

    if (!list.startDate || !list.endDate || !list.workspaceId) return empty;

    const [prs, logins] = await Promise.all([
      this.getMergedPrDurations(list.workspaceId, {
        start: list.startDate,
        end: list.endDate,
      }),
      this.filterLogins(list.workspaceId, filter),
    ]);

    return summarizePrDurations(
      logins ? prs.filter((pr) => pr.author && logins.has(pr.author)) : prs,
    );
  }

  /**
   * For merged PRs no linked GitHub login claims, the assignee of the Ticket
   * whose `prUrl` names the PR, keyed by `repo#number`. A PR linked from
   * Tickets with different assignees is left out rather than guessed.
   */
  private async assigneesOfLinkedTickets(
    workspaceId: string,
    prs: Pick<MergedPrDuration, "key">[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (prs.length === 0) return result;
    // The canonical URL GitHub (and the CLI's `--pr`) writes, matched
    // case-insensitively in case an owner/repo's casing drifted.
    const urls: string[] = [];
    const keyByUrl = new Map<string, string>();
    for (const { key } of prs) {
      const hash = key.lastIndexOf("#");
      const url = `https://github.com/${key.slice(0, hash)}/pull/${key.slice(hash + 1)}`;
      urls.push(url);
      keyByUrl.set(url.toLowerCase(), key);
    }
    const tickets = await this.prisma.ticket.findMany({
      where: {
        product: { workspaceId },
        assigneeId: { not: null },
        prUrl: { in: urls, mode: "insensitive" },
      },
      select: { prUrl: true, assigneeId: true },
    });
    const ambiguous = new Set<string>();
    for (const { prUrl, assigneeId } of tickets) {
      const key = prUrl ? keyByUrl.get(prUrl.toLowerCase()) : undefined;
      if (!key || !assigneeId || ambiguous.has(key)) continue;
      const existing = result.get(key);
      if (existing && existing !== assigneeId) {
        result.delete(key);
        ambiguous.add(key);
      } else {
        result.set(key, assigneeId);
      }
    }
    return result;
  }

  /**
   * Who each merged PR is credited to, keyed by `repo#number`: the user whose
   * linked GitHub login (a key of `userByLogin`, lowercased) authored it, else
   * the assignee of the Ticket that links it ({@link assigneesOfLinkedTickets}).
   * PRs credited to nobody are absent. The one rule behind both the
   * Contributors view and the member-filtered Trends chart.
   */
  private async creditMergedPrs(
    workspaceId: string,
    prs: MergedPrDuration[],
    userByLogin: Map<string, string>,
  ): Promise<Map<string, string>> {
    const assigneeByPr = await this.assigneesOfLinkedTickets(
      workspaceId,
      prs.filter((pr) => !pr.author || !userByLogin.has(pr.author)),
    );
    const credit = new Map<string, string>();
    for (const pr of prs) {
      const userId =
        (pr.author ? userByLogin.get(pr.author) : undefined) ?? assigneeByPr.get(pr.key);
      if (userId) credit.set(pr.key, userId);
    }
    return credit;
  }

  /**
   * The merged PRs {@link getContributions} credits to someone in `memberSet`,
   * so a member-filtered Trends total equals the sum of those members'
   * `mergedPrs` in the Contributors view. Linked logins are resolved over the
   * same people the Contributors view gives a row to — workspace and team
   * members, cycle assignees, and anyone who logged time inside `span` — so a
   * login one of them holds is never handed to a Ticket assignee instead.
   */
  private async prsCreditedTo(
    workspaceId: string,
    prs: MergedPrDuration[],
    memberSet: Set<string>,
    scope: { assigneeIds: string[]; span: TimeWindow | null },
  ): Promise<MergedPrDuration[]> {
    if (prs.length === 0) return prs;
    const [directMembers, teamMembers, timeLoggers] = await Promise.all([
      this.prisma.workspaceUser.findMany({
        where: { workspaceId },
        select: { userId: true },
      }),
      this.prisma.teamUser.findMany({
        where: { team: { workspaceId } },
        select: { userId: true },
      }),
      scope.span
        ? this.prisma.timeEntry.findMany({
            where: {
              workspaceId,
              status: "CONFIRMED",
              startedAt: { gte: scope.span.start, lt: scope.span.end },
              endedAt: { not: null },
            },
            select: { userId: true },
            distinct: ["userId"],
          })
        : Promise.resolve([]),
    ]);
    const identities = await resolveGithubIdentities(this.prisma, workspaceId, [
      ...new Set([
        ...directMembers.map((m) => m.userId),
        ...teamMembers.map((m) => m.userId),
        ...scope.assigneeIds,
        ...timeLoggers.map((e) => e.userId),
      ]),
    ]);
    const userByLogin = new Map(
      [...identities].map(([userId, { login }]) => [login.toLowerCase(), userId]),
    );
    const credit = await this.creditMergedPrs(workspaceId, prs, userByLogin);
    return prs.filter((pr) => {
      const userId = credit.get(pr.key);
      return userId !== undefined && memberSet.has(userId);
    });
  }

  /**
   * Merged PRs for a workspace with their opened→merged duration, deduped by
   * (repo, PR number). Optionally restricted to a merge-time window.
   *
   * Shared by the single-cycle {@link getPrTurnaround} (window-scoped, two
   * queries) and the all-cycles roll-up (one unscoped pass, then bucketed per
   * cycle in memory rather than 2N queries).
   */
  private async getMergedPrDurations(
    workspaceId: string,
    window?: { start: Date; end: Date },
  ): Promise<MergedPrDuration[]> {
    const mergedRows = await this.prisma.gitHubActivity.findMany({
      where: {
        workspaceId,
        eventType: "pull_request",
        prNumber: { not: null },
        prMergedAt: window
          ? { gte: window.start, lte: window.end }
          : { not: null },
      },
      select: {
        prNumber: true,
        repoFullName: true,
        prMergedAt: true,
        prAuthor: true,
      },
    });

    // Dedup to one merged timestamp per (repo, PR number).
    const mergedByPr = new Map<
      string,
      {
        prNumber: number;
        repoFullName: string;
        mergedAt: Date;
        author: string | null;
      }
    >();
    for (const row of mergedRows) {
      if (row.prNumber == null || !row.prMergedAt) continue;
      const key = `${row.repoFullName}#${row.prNumber}`;
      const existing = mergedByPr.get(key);
      if (!existing || row.prMergedAt > existing.mergedAt) {
        mergedByPr.set(key, {
          prNumber: row.prNumber,
          repoFullName: row.repoFullName,
          mergedAt: row.prMergedAt,
          author: row.prAuthor?.toLowerCase() ?? null,
        });
      }
    }

    if (mergedByPr.size === 0) return [];

    const merged = [...mergedByPr.values()];
    const prNumbers = [...new Set(merged.map((m) => m.prNumber))];
    const repoNames = [...new Set(merged.map((m) => m.repoFullName))];

    // Opened events for those PRs → earliest opened timestamp per PR.
    const openedRows = await this.prisma.gitHubActivity.findMany({
      where: {
        workspaceId,
        eventType: "pull_request",
        eventAction: "opened",
        prNumber: { in: prNumbers },
        repoFullName: { in: repoNames },
      },
      select: { prNumber: true, repoFullName: true, eventTimestamp: true },
    });

    const openedByPr = new Map<string, Date>();
    for (const row of openedRows) {
      if (row.prNumber == null) continue;
      const key = `${row.repoFullName}#${row.prNumber}`;
      const existing = openedByPr.get(key);
      if (!existing || row.eventTimestamp < existing) {
        openedByPr.set(key, row.eventTimestamp);
      }
    }

    return [...mergedByPr.entries()].map(([key, { mergedAt, author }]) => {
      const openedAt = openedByPr.get(key);
      // No opened event captured (or a clock-skewed negative) → not measurable,
      // but the PR still counts toward mergedPrCount.
      const ms = openedAt ? mergedAt.getTime() - openedAt.getTime() : null;
      return {
        key,
        mergedAt,
        author,
        hours: ms != null && ms >= 0 ? ms / (1000 * 60 * 60) : null,
      };
    });
  }

  /**
   * Every cycle's metrics for a workspace in one request, plus the summed
   * all-cycles roll-up that heads the Metrics page.
   *
   * Same Ticket-based definitions as {@link getCycleTicketMetrics} (ADR-0047),
   * but batched: one query for the cycles, one for all their tickets, and one
   * pass over the workspace's merged PRs — not 3N queries. Cycles holding no
   * tickets are dropped from the series so an auto-generated empty future cycle
   * doesn't flatten the chart.
   *
   * With a member `filter`, every number narrows to those members (see
   * {@link MetricsMemberFilter}) but the series keeps the same cycles.
   */
  async getAllCyclesMetrics(
    workspaceId: string,
    filter?: MetricsMemberFilter,
  ): Promise<AllCyclesMetricsResult> {
    const empty: AllCyclesMetricsResult = {
      cycleCount: 0,
      totalTickets: 0,
      completedTickets: 0,
      completedPoints: 0,
      totalPoints: 0,
      completionRate: 0,
      mergedPrCount: 0,
      avgPrHours: null,
      medianPrHours: null,
      cycles: [],
    };

    const fetched = await this.prisma.list.findMany({
      where: { workspaceId, listType: "SPRINT" },
      // Chronological for the trend chart; undated cycles fall to the end.
      orderBy: [{ startDate: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        name: true,
        status: true,
        startDate: true,
        endDate: true,
        createdAt: true,
      },
    });

    // Undated cycles (e.g. auto-created by the Notion import, which sets no
    // dates) have no chronology, and createdAt is import order — which can be
    // newest-first. Order them by the number in their name ("Cycle 7"), and
    // slot the ones numbered below the earliest dated cycle BEFORE the dated
    // run — imported history ("Cycle 1".."Cycle 7" before a dated "Cycle 8")
    // then reads oldest → newest even before backfill-cycle-dates.ts has run.
    // Unnumbered ones keep createdAt order at the very end.
    const cycleNumber = (name: string): number | null => {
      const match = /(\d+)\s*$/.exec(name.trim());
      return match?.[1] ? Number(match[1]) : null;
    };
    const datedCycles = fetched.filter((c) => c.startDate);
    const undatedCycles = fetched
      .filter((c) => !c.startDate)
      .sort((a, b) => {
        const an = cycleNumber(a.name);
        const bn = cycleNumber(b.name);
        if (an != null && bn != null) return an - bn;
        if (an != null) return -1;
        if (bn != null) return 1;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });
    const datedNumbers = datedCycles
      .map((c) => cycleNumber(c.name))
      .filter((n): n is number => n != null);
    const earliestDatedNumber = datedNumbers.length
      ? Math.min(...datedNumbers)
      : null;
    const preDated = (c: (typeof fetched)[number]) => {
      const n = cycleNumber(c.name);
      return (
        earliestDatedNumber != null && n != null && n < earliestDatedNumber
      );
    };
    const cycles = [
      ...undatedCycles.filter(preDated),
      ...datedCycles,
      ...undatedCycles.filter((c) => !preDated(c)),
    ];

    if (cycles.length === 0) return empty;

    // Fetched unfiltered: whether a cycle has tickets AT ALL decides if it's
    // on the chart, so filtering to a member keeps the same x-axis (with zeros
    // where they had nothing) instead of silently dropping cycles.
    const tickets = await this.prisma.ticket.findMany({
      where: { cycleId: { in: cycles.map((c) => c.id) } },
      select: {
        cycleId: true,
        status: true,
        points: true,
        assigneeId: true,
        createdById: true,
      },
    });
    const memberIds = filterMemberIds(filter);
    const memberSet = memberIds ? new Set(memberIds) : null;
    // Like the member filter, machine-filed tickets are dropped after the
    // fetch: a cycle holding only those stays on the chart, at zero.
    const machineAuthorId = await this.machineAuthorId(filter);

    const ticketsByCycle = new Map<
      string,
      { total: number; completed: number; completedPoints: number; totalPoints: number }
    >();
    for (const ticket of tickets) {
      if (!ticket.cycleId) continue;
      const bucket = ticketsByCycle.get(ticket.cycleId) ?? {
        total: 0,
        completed: 0,
        completedPoints: 0,
        totalPoints: 0,
      };
      ticketsByCycle.set(ticket.cycleId, bucket);
      if (memberSet && !(ticket.assigneeId && memberSet.has(ticket.assigneeId))) {
        continue;
      }
      if (machineAuthorId && ticket.createdById === machineAuthorId) continue;
      const points = ticket.points ?? 0;
      bucket.total += 1;
      bucket.totalPoints += points;
      if (COMPLETED_TICKET_STATUSES.has(ticket.status)) {
        bucket.completed += 1;
        bucket.completedPoints += points;
      }
    }

    // Bound the PR scan to the union of every cycle window. A PR merged
    // outside all of them is discarded below anyway, so this is equivalent to
    // an unscoped fetch — but it keeps the query (and the `prNumber IN (…)`
    // list it builds) proportional to the cycles' span rather than to the
    // workspace's entire GitHubActivity history. No dated cycle → no window to
    // fall in, so skip the two queries entirely.
    const unionWindow = unionOf(cycleWindows(cycles));

    const mergedPrs = unionWindow
      ? await this.getMergedPrDurations(workspaceId, unionWindow)
      : [];
    // With a member filter, keep the PRs the Contributors view credits to a
    // ticked member: by linked login, else by the linking Ticket's assignee.
    // Its all-cycles scope is the cycles holding tickets, so time loggers are
    // looked up over those cycles' span. Average PR hours use this same set.
    const allPrs = memberSet
      ? await this.prsCreditedTo(workspaceId, mergedPrs, memberSet, {
          assigneeIds: tickets
            .map((t) => t.assigneeId)
            .filter((id): id is string => id != null),
          span: unionOf(cycleWindows(cycles.filter((c) => ticketsByCycle.has(c.id)))),
        })
      : mergedPrs;

    const points: CycleMetricsPoint[] = [];
    // PRs counted in at least one cycle window, so overlapping windows don't
    // double-count them in the roll-up.
    const prsInAnyCycle = new Map<string, MergedPrDuration>();

    for (const cycle of cycles) {
      const bucket = ticketsByCycle.get(cycle.id);
      if (!bucket) continue; // empty cycle — nothing to plot

      const cyclePrs =
        cycle.startDate && cycle.endDate
          ? allPrs.filter(
              (pr) =>
                pr.mergedAt >= cycle.startDate! && pr.mergedAt <= cycle.endDate!,
            )
          : [];
      for (const pr of cyclePrs) prsInAnyCycle.set(pr.key, pr);
      const cyclePrSummary = summarizePrDurations(cyclePrs);

      points.push({
        cycleId: cycle.id,
        cycleName: cycle.name,
        status: cycle.status,
        startDate: cycle.startDate,
        endDate: cycle.endDate,
        totalTickets: bucket.total,
        completedTickets: bucket.completed,
        completedPoints: bucket.completedPoints,
        totalPoints: bucket.totalPoints,
        completionRate:
          bucket.total > 0 ? (bucket.completed / bucket.total) * 100 : 0,
        mergedPrCount: cyclePrSummary.mergedPrCount,
        avgPrHours: cyclePrSummary.avgHours,
      });
    }

    if (points.length === 0) return empty;

    const totals = points.reduce(
      (acc, p) => ({
        totalTickets: acc.totalTickets + p.totalTickets,
        completedTickets: acc.completedTickets + p.completedTickets,
        completedPoints: acc.completedPoints + p.completedPoints,
        totalPoints: acc.totalPoints + p.totalPoints,
      }),
      {
        totalTickets: 0,
        completedTickets: 0,
        completedPoints: 0,
        totalPoints: 0,
      },
    );

    const prSummary = summarizePrDurations([...prsInAnyCycle.values()]);

    return {
      cycleCount: points.length,
      ...totals,
      completionRate:
        totals.totalTickets > 0
          ? (totals.completedTickets / totals.totalTickets) * 100
          : 0,
      mergedPrCount: prSummary.mergedPrCount,
      avgPrHours: prSummary.avgHours,
      medianPrHours: prSummary.medianHours,
      cycles: points,
    };
  }

  /**
   * Per-person contributions for the Metrics page: one row per workspace
   * member (plus anyone else with activity in scope, and an "Unassigned" row
   * for tickets nobody owns).
   *
   * Scope is one cycle (`cycleId`) or, when omitted, every cycle holding a
   * ticket — the same set the all-cycles roll-up sums. Tickets attribute by
   * assignee; PRs merged by the author's linked GitHub login, else by the
   * assignee of the Ticket linking the PR; commits by GitHub login only
   * (members without a linked login get `githubLinked: false`); time by who
   * logged it.
   * PRs/commits/time count only inside the cycle window(s). Computed live,
   * batched, nothing persisted (ADR-0047). Returns every row — the page
   * filters to selected members client-side so one fetch serves any filter.
   */
  async getContributions(
    workspaceId: string,
    cycleId?: string,
    opts?: Pick<MetricsMemberFilter, "excludeMachineFiled">,
  ): Promise<ContributionsResult> {
    const machineAuthorId = await this.machineAuthorId(opts);
    const cyclesInWorkspace = await this.prisma.list.findMany({
      where: {
        workspaceId,
        listType: "SPRINT",
        ...(cycleId ? { id: cycleId } : {}),
      },
      select: { id: true, startDate: true, endDate: true },
    });

    const [tickets, directMembers, teamMembers] = await Promise.all([
      this.prisma.ticket.findMany({
        where: { cycleId: { in: cyclesInWorkspace.map((c) => c.id) } },
        select: {
          cycleId: true,
          status: true,
          points: true,
          assigneeId: true,
          createdById: true,
        },
      }),
      this.prisma.workspaceUser.findMany({
        where: { workspaceId },
        select: { userId: true },
      }),
      this.prisma.teamUser.findMany({
        where: { team: { workspaceId } },
        select: { userId: true },
      }),
    ]);

    // All-cycles scope mirrors the roll-up: only cycles holding tickets. A
    // single picked cycle keeps its window even when it has no tickets.
    const cyclesWithTickets = new Set(tickets.map((t) => t.cycleId));
    const scopedCycles = cycleId
      ? cyclesInWorkspace
      : cyclesInWorkspace.filter((c) => cyclesWithTickets.has(c.id));
    const scopedCycleIds = new Set(scopedCycles.map((c) => c.id));
    const windows = cycleWindows(scopedCycles);
    const span = unionOf(windows);

    const memberIds = new Set([
      ...directMembers.map((m) => m.userId),
      ...teamMembers.map((m) => m.userId),
    ]);
    const assigneeIds = tickets
      .map((t) => t.assigneeId)
      .filter((id): id is string => id != null);

    const [prs, pushes, timeEntries] = await Promise.all([
      span ? this.getMergedPrDurations(workspaceId, span) : Promise.resolve([]),
      span
        ? this.prisma.gitHubActivity.findMany({
            where: {
              workspaceId,
              eventType: "push",
              commitAuthor: { not: null },
              eventTimestamp: { gte: span.start, lte: span.end },
            },
            // externalId is the full commit SHA; commitSha is only 7 chars.
            select: { externalId: true, commitAuthor: true, eventTimestamp: true },
          })
        : Promise.resolve([]),
      span
        ? this.prisma.timeEntry.findMany({
            where: {
              workspaceId,
              status: "CONFIRMED",
              // Exclusive end, matching the cycle's untracked-work metric.
              startedAt: { gte: span.start, lt: span.end },
              endedAt: { not: null },
              // Time on a machine-filed ticket goes with the ticket, as in
              // "Where the work goes". Time on an Action with no ticket stays.
              ...(machineAuthorId
                ? { NOT: { action: { ticket: { createdById: machineAuthorId } } } }
                : {}),
            },
            select: { userId: true, startedAt: true, endedAt: true },
          })
        : Promise.resolve([]),
    ]);

    // Everyone who can get a row: members, assignees and anyone who logged
    // time (a former member may appear through time alone) — so every row's
    // GitHub link is resolved, not just members' and assignees'.
    const identities = await resolveGithubIdentities(this.prisma, workspaceId, [
      ...new Set([
        ...memberIds,
        ...assigneeIds,
        ...timeEntries.map((e) => e.userId),
      ]),
    ]);

    const userByLogin = new Map(
      [...identities].map(([userId, { login }]) => [login.toLowerCase(), userId]),
    );

    type Tally = Omit<
      ContributorRow,
      | "name"
      | "email"
      | "image"
      | "isMember"
      | "githubLinked"
      | "githubLogin"
      | "githubLoginSource"
    >;
    const UNASSIGNED = "";
    const rows = new Map<string, Tally>();
    const rowFor = (userId: string | null) => {
      const key = userId ?? UNASSIGNED;
      let row = rows.get(key);
      if (!row) {
        row = {
          userId,
          assignedTickets: 0,
          completedTickets: 0,
          completedPoints: 0,
          totalPoints: 0,
          mergedPrs: 0,
          commits: 0,
          minutesLogged: 0,
        };
        rows.set(key, row);
      }
      return row;
    };
    for (const id of memberIds) rowFor(id);

    for (const ticket of tickets) {
      if (!ticket.cycleId || !scopedCycleIds.has(ticket.cycleId)) continue;
      // Dropped here, not in the query: the cycle scope above mirrors the
      // roll-up, which keeps a cycle that holds only machine-filed tickets.
      if (machineAuthorId && ticket.createdById === machineAuthorId) continue;
      const row = rowFor(ticket.assigneeId);
      const points = ticket.points ?? 0;
      row.assignedTickets += 1;
      row.totalPoints += points;
      if (COMPLETED_TICKET_STATUSES.has(ticket.status)) {
        row.completedTickets += 1;
        row.completedPoints += points;
      }
    }

    const prsInWindow = prs.filter((pr) => inAnyWindow(pr.mergedAt, windows));
    // The author's linked login wins; a PR nobody's login matches falls back
    // to the assignee of the Ticket that links it (`Ticket.prUrl`).
    const prCredit = await this.creditMergedPrs(workspaceId, prsInWindow, userByLogin);
    for (const userId of prCredit.values()) rowFor(userId).mergedPrs += 1;

    const seenCommits = new Set<string>();
    for (const push of pushes) {
      if (!push.commitAuthor || !inAnyWindow(push.eventTimestamp, windows)) continue;
      if (seenCommits.has(push.externalId)) continue;
      seenCommits.add(push.externalId);
      const userId = userByLogin.get(push.commitAuthor.toLowerCase());
      if (userId) rowFor(userId).commits += 1;
    }

    for (const entry of timeEntries) {
      if (!entry.endedAt || !inAnyWindow(entry.startedAt, windows, { endExclusive: true })) {
        continue;
      }
      rowFor(entry.userId).minutesLogged += Math.max(
        0,
        Math.round((entry.endedAt.getTime() - entry.startedAt.getTime()) / 60_000),
      );
    }

    const userIds = [...rows.keys()].filter((key) => key !== UNASSIGNED);
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true, image: true },
    });
    const userById = new Map(users.map((u) => [u.id, u]));

    const result: ContributorRow[] = [...rows.values()].map((row) => {
      const user = row.userId ? userById.get(row.userId) : undefined;
      const identity = row.userId ? identities.get(row.userId) : undefined;
      return {
        ...row,
        name: user?.name ?? null,
        email: user?.email ?? null,
        image: user?.image ?? null,
        isMember: row.userId != null && memberIds.has(row.userId),
        githubLinked: identity != null,
        githubLogin: identity?.login ?? null,
        githubLoginSource: identity?.source ?? null,
      };
    });

    const label = (r: ContributorRow) => r.name ?? r.email ?? "";
    result.sort((a, b) => {
      if (a.userId == null) return 1;
      if (b.userId == null) return -1;
      return (
        b.completedTickets - a.completedTickets ||
        b.completedPoints - a.completedPoints ||
        label(a).localeCompare(label(b))
      );
    });

    // An "Unassigned" row with nothing in it is noise.
    return {
      rows: result.filter((r) => r.userId != null || r.assignedTickets > 0),
    };
  }

  /**
   * Metrics page "Where the work goes": tickets, points and confirmed time
   * grouped by label and by Pillar, over one cycle or the whole workspace.
   *
   * Tickets count when someone started or finished them
   * ({@link WORKED_TICKET_STATUSES}) — a backlog full of ideas says nothing
   * about where effort went. Time is every confirmed entry on an Action linked
   * to a ticket in scope (cycle scope: the cycle's tickets in any state).
   * The member filter matches tickets by assignee and time by who logged it.
   */
  async getLabelBreakdown(
    workspaceId: string,
    opts?: { cycleId?: string } & MetricsMemberFilter,
  ): Promise<LabelBreakdownResult> {
    const memberIds = filterMemberIds(opts);
    const cycleId = opts?.cycleId;
    const machineAuthorId = await this.machineAuthorId(opts);
    // In the scope, so time logged on a machine-filed ticket is left out too.
    const ticketScope: Prisma.TicketWhereInput = {
      ...(cycleId ? { cycleId } : {}),
      product: { workspaceId },
      ...(machineAuthorId ? { createdById: { not: machineAuthorId } } : {}),
    };
    const { tickets, timeEntries } = await this.loadBreakdownInputs(ticketScope, memberIds);
    return computeLabelBreakdown(tickets, timeEntries);
  }

  /**
   * "Where the work goes" per cycle, oldest first, for the line view: the
   * last {@link LABEL_TREND_CYCLES} cycles that have started.
   */
  async getLabelTrend(
    workspaceId: string,
    opts?: MetricsMemberFilter,
  ): Promise<LabelTrendPoint[]> {
    const memberIds = filterMemberIds(opts);
    const now = new Date();
    const recent = await this.prisma.list.findMany({
      where: {
        workspaceId,
        listType: "SPRINT",
        OR: [{ startDate: null }, { startDate: { lte: now } }],
      },
      orderBy: RECENT_CYCLE_ORDER,
      take: LABEL_TREND_CYCLES,
      select: { id: true, name: true, startDate: true, endDate: true },
    });
    if (recent.length === 0) return [];
    const cycles = [...recent].reverse();

    const machineAuthorId = await this.machineAuthorId(opts);
    const { tickets, timeEntries } = await this.loadBreakdownInputs(
      {
        cycleId: { in: cycles.map((c) => c.id) },
        product: { workspaceId },
        ...(machineAuthorId ? { createdById: { not: machineAuthorId } } : {}),
      },
      memberIds,
    );
    return computeLabelTrend(cycles, tickets, timeEntries);
  }

  /**
   * Rows behind "Where the work goes": worked tickets in scope, confirmed time
   * on any ticket in scope, and the tags of every ticket that time touches.
   */
  private async loadBreakdownInputs(
    ticketScope: Prisma.TicketWhereInput,
    memberIds: string[] | null,
  ) {
    const tagFields = {
      select: {
        tag: { select: { id: true, name: true, color: true, category: true } },
      },
    } as const;
    // A ticket inherits its Epic's and its Feature's Pillars (ADR-0086) — never their labels.
    const tagSelect = {
      tags: tagFields,
      epic: { select: { tags: tagFields } },
      feature: { select: { tags: tagFields } },
    } as const;

    const [counted, entries] = await Promise.all([
      this.prisma.ticket.findMany({
        where: {
          ...ticketScope,
          status: { in: [...WORKED_TICKET_STATUSES] },
          ...(memberIds ? { assigneeId: { in: memberIds } } : {}),
        },
        select: { id: true, points: true, cycleId: true, ...tagSelect },
      }),
      this.prisma.timeEntry.findMany({
        where: {
          status: "CONFIRMED",
          endedAt: { not: null },
          action: { ticket: ticketScope },
          ...(memberIds ? { userId: { in: memberIds } } : {}),
        },
        select: {
          startedAt: true,
          endedAt: true,
          action: { select: { ticketId: true } },
        },
      }),
    ]);

    const timeEntries = entries.flatMap((e) =>
      e.action.ticketId && e.endedAt
        ? [
            {
              ticketId: e.action.ticketId,
              minutes: Math.max(
                0,
                Math.round((e.endedAt.getTime() - e.startedAt.getTime()) / 60_000),
              ),
            },
          ]
        : [],
    );

    // Time can sit on tickets outside the counted set (still in the backlog,
    // or assigned to someone outside the filter); load their tags too.
    const countedIds = new Set(counted.map((t) => t.id));
    const extraIds = [
      ...new Set(timeEntries.map((e) => e.ticketId).filter((id) => !countedIds.has(id))),
    ];
    const extra =
      extraIds.length > 0
        ? await this.prisma.ticket.findMany({
            where: { id: { in: extraIds } },
            select: { id: true, points: true, cycleId: true, ...tagSelect },
          })
        : [];

    const toBreakdown =
      (isCounted: boolean) =>
      (t: (typeof counted)[number]): BreakdownTicket & { cycleId: string | null } => ({
        id: t.id,
        cycleId: t.cycleId,
        points: t.points,
        counted: isCounted,
        tags: [
          ...t.tags.map((tt) => tt.tag),
          ...[...(t.epic?.tags ?? []), ...(t.feature?.tags ?? [])]
            .map((ct) => ct.tag)
            .filter((tag) => tag.category === PILLAR_CATEGORY),
        ],
      });

    return {
      tickets: [...counted.map(toBreakdown(true)), ...extra.map(toBreakdown(false))],
      timeEntries,
    };
  }

  /**
   * List a workspace's cycles (SPRINT lists) for the Metrics page selector.
   * Ordered most-recent-first by start date (undated cycles last, by recency).
   */
  async getWorkspaceCycles(workspaceId: string): Promise<CycleSummary[]> {
    const cycles = await this.prisma.list.findMany({
      where: { workspaceId, listType: "SPRINT" },
      orderBy: RECENT_CYCLE_ORDER,
      select: {
        id: true,
        name: true,
        status: true,
        startDate: true,
        endDate: true,
      },
    });

    return cycles.map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      startDate: c.startDate,
      endDate: c.endDate,
    }));
  }

  /**
   * Ticket-based cycle metrics for the Metrics page.
   *
   * Computes velocity and completion over the cycle's **Tickets**
   * (`Ticket.cycleId`), not its Actions — the product workflow assigns cycle
   * work as Tickets, so the Action-based {@link getSprintMetrics} returns zeros
   * for these cycles. Velocity is a completed-ticket count (headline) plus
   * summed points; "completed" = {@link COMPLETED_TICKET_STATUSES}. Computed
   * live; nothing persisted. See ADR-0047.
   */
  async getCycleTicketMetrics(
    listId: string,
    filter?: MetricsMemberFilter,
  ): Promise<CycleTicketMetricsResult> {
    const list = await this.prisma.list.findUniqueOrThrow({
      where: { id: listId },
      select: { id: true, name: true, startDate: true, endDate: true, workspaceId: true },
    });

    const memberIds = filterMemberIds(filter);
    const machineAuthorId = await this.machineAuthorId(filter);

    const tickets = await this.prisma.ticket.findMany({
      where: {
        cycleId: listId,
        ...(memberIds ? { assigneeId: { in: memberIds } } : {}),
        ...(machineAuthorId ? { createdById: { not: machineAuthorId } } : {}),
      },
      select: { status: true, points: true },
    });

    // Untracked work: confirmed time in the cycle window on Actions with no
    // Ticket. Only a dated cycle has a window; an undated one reports zero.
    let untrackedWorkEntries = 0;
    let untrackedWorkMinutes = 0;
    if (list.startDate && list.endDate) {
      const untracked = await this.prisma.timeEntry.findMany({
        where: {
          workspaceId: list.workspaceId,
          status: "CONFIRMED",
          startedAt: { gte: list.startDate, lt: list.endDate },
          endedAt: { not: null },
          action: { ticketId: null },
          ...(memberIds ? { userId: { in: memberIds } } : {}),
        },
        select: { startedAt: true, endedAt: true },
      });
      untrackedWorkEntries = untracked.length;
      untrackedWorkMinutes = untracked.reduce(
        (sum, e) => sum + Math.max(0, Math.round((e.endedAt!.getTime() - e.startedAt.getTime()) / 60_000)),
        0,
      );
    }

    const statusCounts: Record<string, number> = {};
    for (const ticket of tickets) {
      statusCounts[ticket.status] = (statusCounts[ticket.status] ?? 0) + 1;
    }

    const completed = tickets.filter((t) =>
      COMPLETED_TICKET_STATUSES.has(t.status),
    );
    const completedTickets = completed.length;
    const totalTickets = tickets.length;
    const completedPoints = completed.reduce(
      (sum, t) => sum + (t.points ?? 0),
      0,
    );
    const totalPoints = tickets.reduce((sum, t) => sum + (t.points ?? 0), 0);
    const completionRate =
      totalTickets > 0 ? (completedTickets / totalTickets) * 100 : 0;

    return {
      cycleId: list.id,
      cycleName: list.name,
      startDate: list.startDate,
      endDate: list.endDate,
      totalTickets,
      completedTickets,
      completedPoints,
      totalPoints,
      completionRate,
      statusCounts,
      untrackedWorkEntries,
      untrackedWorkMinutes,
    };
  }

  /**
   * Ticket-based velocity trend across recent completed cycles. Each cycle is
   * recomputed live via {@link getCycleTicketMetrics}. Returned most-recent-first.
   */
  async getTicketVelocityHistory(
    workspaceId: string,
    count = 5,
  ): Promise<CycleVelocityPoint[]> {
    const cycles = await this.prisma.list.findMany({
      where: {
        workspaceId,
        listType: "SPRINT",
        status: "COMPLETED",
      },
      orderBy: { endDate: "desc" },
      take: count,
      select: { id: true },
    });

    const metrics = await Promise.all(
      cycles.map((cycle) => this.getCycleTicketMetrics(cycle.id)),
    );

    return metrics.map((m) => ({
      cycleId: m.cycleId,
      cycleName: m.cycleName,
      endDate: m.endDate,
      completedTickets: m.completedTickets,
      completedPoints: m.completedPoints,
      completionRate: m.completionRate,
    }));
  }

  /**
   * Metrics page (UI): weekly throughput and cycle-time percentiles over the
   * trailing `weeks` weeks, for every ticket in the workspace — no cycle and no
   * points needed. Finish and start times come from the activity event log;
   * the derivation is shared with the product Overview (`deliveryFlow.ts`) so
   * the two pages report the same median.
   */
  async getDeliveryFlow(
    workspaceId: string,
    opts?: { weeks?: number } & MetricsMemberFilter,
  ): Promise<DeliveryFlowResult> {
    const weeks = opts?.weeks ?? 12;
    const now = new Date();
    const machineAuthorId = await this.machineAuthorId(opts);

    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { effortUnit: true },
    });
    const unit: EffortUnit = workspace?.effortUnit ?? "STORY_POINTS";

    const { tickets, moves } = await this.loadFlowInputs(workspaceId, now, weeks, {
      memberIds: filterMemberIds(opts),
      createdById: machineAuthorId ? { not: machineAuthorId } : undefined,
    });

    return computeDeliveryFlow(tickets, moves, now, weeks, {
      sizeLabel: (points) => effortToLabel(points, unit),
    });
  }

  /**
   * Metrics page "Bug flow": open bugs now, and bugs opened against bugs
   * closed per week over the trailing `weeks` weeks, for every ticket of type
   * BUG in the workspace. The arithmetic is `bugFlow.ts`; this loads its rows.
   * The member filter matches by assignee, like every ticket number.
   */
  async getBugFlow(
    workspaceId: string,
    opts?: { weeks?: number; labelId?: string } & MetricsMemberFilter,
  ): Promise<BugFlowReport> {
    const weeks = opts?.weeks ?? 12;
    const now = new Date();
    const memberIds = filterMemberIds(opts);
    const machineAuthorId = await this.machineAuthorId(opts);

    // A label the picker lists: of this workspace or global, not archived,
    // not a Pillar. Any other id (a stale link, an archived label, a Pillar)
    // falls back to every bug, so the numbers match the picker's "All bugs".
    // `category` is spelled out because `{ not: "pillar" }` alone would also
    // drop the null category most labels have.
    const label = opts?.labelId
      ? await this.prisma.tag.findFirst({
          where: {
            id: opts.labelId,
            archivedAt: null,
            AND: [
              { OR: [{ workspaceId }, { workspaceId: null }] },
              { OR: [{ category: null }, { category: { not: PILLAR_CATEGORY } }] },
            ],
          },
          select: { id: true, name: true, createdAt: true },
        })
      : null;

    const rows = await this.prisma.ticket.findMany({
      where: {
        product: { workspaceId },
        type: "BUG",
        ...(memberIds ? { assigneeId: { in: memberIds } } : {}),
        ...(machineAuthorId ? { createdById: { not: machineAuthorId } } : {}),
      },
      select: {
        id: true,
        status: true,
        createdAt: true,
        completedAt: true,
        updatedAt: true,
        ...(label ? { tags: { select: { tagId: true } } } : {}),
      },
    });
    const bugs = bugsWithLabel(
      rows.map(({ tags, ...b }: (typeof rows)[number] & { tags?: { tagId: string }[] }) => ({
        ...b,
        labelIds: tags?.map((t) => t.tagId),
      })),
      label?.id,
    );

    // Only a status change inside the window needs its events: a bug closed,
    // reopened or created in the window was saved at or after that change, so
    // `updatedAt >= windowStart` is a safe superset. A bug last saved before
    // the window kept its current status through all of it.
    const windowStart = flowWindowStart(now, weeks);
    const datedIds = bugs.filter((b) => b.updatedAt >= windowStart).map((b) => b.id);
    const events =
      datedIds.length > 0
        ? await this.prisma.workspaceActivityEvent.findMany({
            where: {
              workspaceId,
              entityType: "ticket",
              entityId: { in: datedIds },
              action: "status_changed",
            },
            orderBy: { createdAt: "asc" },
            select: { entityId: true, metadata: true, createdAt: true },
          })
        : [];

    const moves = statusMovesFromEvents(events);
    return {
      ...computeBugFlow(bugs, moves, now, weeks, label),
      backlog: computeBugBacklog(bugs, moves, now, weeks, label),
    };
  }

  /**
   * How many tickets the machine-filed switch leaves out over the trailing
   * `weeks` weeks: Errol's tickets created in the window, plus the ones
   * completed in it (dated exactly as Delivery flow dates them, so
   * `completed` is the difference the switch makes to that chart). The member
   * filter narrows it by assignee like every other number.
   */
  async getMachineFiledSummary(
    workspaceId: string,
    opts?: { weeks?: number } & Pick<MetricsMemberFilter, "memberIds">,
  ): Promise<MachineFiledSummary> {
    const weeks = opts?.weeks ?? 12;
    const now = new Date();
    const none: MachineFiledSummary = { weeks, tickets: 0, created: 0, completed: 0 };
    const errolId = await findErrolId(this.prisma);
    if (!errolId) return none;

    const memberIds = filterMemberIds(opts);
    const windowStart = flowWindowStart(now, weeks);
    const [createdRows, flow] = await Promise.all([
      this.prisma.ticket.findMany({
        where: {
          product: { workspaceId },
          createdById: errolId,
          createdAt: { gte: windowStart },
          ...(memberIds ? { assigneeId: { in: memberIds } } : {}),
        },
        select: { id: true },
      }),
      this.loadFlowInputs(workspaceId, now, weeks, { memberIds, createdById: errolId }),
    ]);

    const completedIds = completedInWindowIds(flow.tickets, flow.moves, now, weeks);
    const all = new Set([...createdRows.map((t) => t.id), ...completedIds]);
    return {
      weeks,
      tickets: all.size,
      created: createdRows.length,
      completed: completedIds.length,
    };
  }

  /**
   * Rows behind Delivery flow: the workspace's completed tickets that could
   * have finished in the window, and their status moves, oldest first.
   */
  private async loadFlowInputs(
    workspaceId: string,
    now: Date,
    weeks: number,
    scope: { memberIds: string[] | null; createdById?: Prisma.TicketWhereInput["createdById"] },
  ): Promise<{ tickets: DeliveryFlowTicket[]; moves: StatusMove[] }> {
    // A ticket finished inside the window was saved at or after its finish,
    // so `updatedAt >= windowStart` is a safe superset of the tickets that
    // count; computeDeliveryFlow drops the ones whose finish event is older.
    const rows = await this.prisma.ticket.findMany({
      where: {
        product: { workspaceId },
        status: { in: ["DONE", "DEPLOYED"] },
        updatedAt: { gte: flowWindowStart(now, weeks) },
        ...(scope.memberIds ? { assigneeId: { in: scope.memberIds } } : {}),
        ...(scope.createdById !== undefined ? { createdById: scope.createdById } : {}),
      },
      select: {
        id: true,
        status: true,
        completedAt: true,
        updatedAt: true,
        points: true,
        number: true,
        shortId: true,
        title: true,
        product: { select: { slug: true, name: true, funTicketIds: true } },
      },
    });
    const tickets: DeliveryFlowTicket[] = rows.map((t) => ({
      id: t.id,
      status: t.status,
      completedAt: t.completedAt,
      updatedAt: t.updatedAt,
      points: t.points,
      ref: {
        id: t.id,
        urlId: ticketUrlId(t),
        displayId: ticketDisplayId(t.product, t),
        title: t.title,
        productSlug: t.product.slug,
      },
    }));
    const events =
      tickets.length > 0
        ? await this.prisma.workspaceActivityEvent.findMany({
            where: {
              workspaceId,
              entityType: "ticket",
              entityId: { in: tickets.map((t) => t.id) },
              action: "status_changed",
            },
            orderBy: { createdAt: "asc" },
            select: { entityId: true, metadata: true, createdAt: true },
          })
        : [];

    return { tickets, moves: statusMovesFromEvents(events) };
  }
}

// Export singleton instance
export const sprintAnalyticsService = new SprintAnalyticsService(db);
