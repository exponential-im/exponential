/**
 * TimeEntryService
 *
 * Owns the lifecycle of TimeEntry records. Every TimeEntry is anchored to an
 * Action; only one entry per user can be running at a time (single global timer
 * with silent auto-stop).
 *
 * Public API (v1):
 *   - start({ userId, typedTitle?, workspaceId? }) → creates Action + TimeEntry
 *   - start({ userId, ticketId, typedTitle? })     → reuses the person's timer
 *                                                    Action on that Ticket
 *   - stop({ userId, entryId? })                   → stamps endedAt, resyncs Action.timeSpentMins
 *   - getActive({ userId })                        → currently running TimeEntry, if any
 *
 * Daily worklog (ADR-0061):
 *   - create({ userId, actionId, startedAt, endedAt, status, … }) → a completed
 *     entry with explicit bounds; never touches the running Timer. `PROPOSED`
 *     entries stay out of `Action.timeSpentMins` until confirmed.
 *   - upsertBySourceRef(…)                          → idempotent create keyed
 *     on (userId, sourceRef); a CONFIRMED match is never re-touched.
 */

import { TRPCError } from "@trpc/server";
import type {
  Prisma,
  PrismaClient,
  TimeEntry,
  TimeEntryStatus,
} from "@prisma/client";
import { recordActivity } from "~/server/services/activity/recordActivity";
import {
  appendReference,
  reconcileProposed,
  type ManualInterval,
  type ProposedPiece,
} from "./reconcile";
import { FORGOTTEN_QUIET_MINUTES, judgeForgottenTimer, type SpanEntry } from "~/lib/time/forgottenTimer";
import { computeDayReport, type DayReport, type TimeSplit } from "./dayReport";
import { computeRangeReport, type RangeReport } from "./rangeReport";
import { computeProjectTimeReport, type ProjectTimeReport } from "./projectTimeReport";
import { computeWorkspaceTimeReport, type WorkspaceTimeReport } from "./workspaceTimeReport";

export type TimeEntryWithAction = Prisma.TimeEntryGetPayload<{
  include: {
    action: {
      select: {
        id: true;
        name: true;
        projectId: true;
        workspaceId: true;
      };
    };
  };
}>;

interface StartInput {
  userId: string;
  /**
   * Attach the new TimeEntry to an existing Action. When provided, no new
   * Action is created. The caller is responsible for resolving the actionId
   * (e.g. via `action.searchByTitle`).
   */
  actionId?: string;
  /**
   * Log against a Ticket: the entry goes on the person's timer Action for
   * that Ticket, created on first use and reused after (one per person per
   * Ticket, so repeated Play adds no rows to the Ticket's actions). The
   * workspace is the ticket's product's; `projectId`/`workspaceId` are ignored.
   */
  ticketId?: string;
  /**
   * Used only when actionId is omitted. In ticket mode it becomes the
   * entry's note (the Action is named after the Ticket).
   */
  typedTitle?: string;
  /** Used only when actionId is omitted (otherwise inherited from the action). */
  projectId?: string | null;
  /** Used only when actionId is omitted (otherwise inherited from the action). */
  workspaceId?: string | null;
  /**
   * An agent is operating the Timer (Zoe acting for the person, ADR-0070):
   * the new entry is born `PROPOSED`, and a running entry this start
   * auto-stops becomes `PROPOSED` too. See `stop`.
   */
  agentActing?: boolean;
}

interface StopInput {
  userId: string;
  entryId?: string;
  /** An agent is operating the Timer (ADR-0070): the stopped entry is `PROPOSED`. See `stop`. */
  agentActing?: boolean;
}

export interface CreateInput {
  /** Whose time it is — under an External agent, the agent's OWNER (ADR-0061). */
  userId: string;
  actionId: string;
  startedAt: Date;
  endedAt: Date;
  /** "manual" | "claude-desktop" | "agent-run" | "meeting" (see CONTEXT.md "Time"). */
  source: string;
  status: TimeEntryStatus;
  /** Idempotency key; unique per owner. */
  sourceRef?: string | null;
  note?: string | null;
  /** The ExternalAgent that wrote the row; null for human-made entries. */
  createdByAgentId?: string | null;
  /** How sure the writer was of the Action placement; only "high" can be auto-confirmed (ADR-0088). */
  placementConfidence?: PlacementConfidence | null;
}

export type PlacementConfidence = "high" | "medium" | "low";

/** Proposed time older than this, untouched, is auto-confirmed for people who opted in (ADR-0088). */
export const AUTO_CONFIRM_AFTER_MS = 48 * 60 * 60 * 1000;

/** Proposed time the worklog writes and auto-confirm may confirm. */
export const AUTO_CONFIRM_SOURCES = ["claude-desktop", "meeting"];

interface GetActiveInput {
  userId: string;
}

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * `created` / `updated`: proposed pieces were written; `left`: a CONFIRMED
 * row already carries this ref and was not touched; `merged`: manual time on
 * the same Action covers it, so the manual entries were annotated instead;
 * `dropped`: manual time on other Actions covered every minute.
 */
export type UpsertOutcome = "created" | "updated" | "left" | "merged" | "dropped";

export interface UpsertResult {
  /** The first written piece, or the untouched CONFIRMED row; null for merged/dropped. */
  entry: TimeEntryWithAction | null;
  outcome: UpsertOutcome;
  /** Every piece written (one, or several when manual time split the proposal). */
  pieces: TimeEntryWithAction[];
  /** Manual entry ids that now carry the conversation reference in their note. */
  mergedInto: string[];
}

/** Manual time for reconciliation: the Timer's legacy stamp and hand-made entries. */
const MANUAL_SOURCES = ["plugin", "manual"];

/**
 * The Action fields the day and range reports read: its Project and Ticket,
 * which give it a Product. Shared by `rangeReport` and `workspaceRangeReport`.
 */
const REPORT_ACTION_SELECT = {
  id: true,
  name: true,
  projectId: true,
  ticketId: true,
  project: { select: { id: true, name: true, productId: true } },
  ticket: {
    select: { id: true, number: true, shortId: true, title: true, productId: true },
  },
} satisfies Prisma.ActionSelect;

const ACTION_INCLUDE = {
  action: {
    select: { id: true, name: true, projectId: true, workspaceId: true },
  },
} as const;

/**
 * Confirmed time is the person's own record (ADR-0061): an agent acting for
 * them (Zoe, ADR-0070) may correct or discard Proposed time, never change or
 * remove what the person confirmed.
 */
function assertNotConfirmed(status: TimeEntryStatus): void {
  if (status === "CONFIRMED") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Confirmed time can only be changed or deleted by the person themselves — agents (including Zoe) cannot",
    });
  }
}

/**
 * The data a just-completed TimeEntry needs to surface as a `time_entry`
 * activity event. Collected inside the stop transaction so the activity write
 * (which runs after commit, on the non-transactional client) has everything it
 * needs without a follow-up read.
 */
interface CompletedEntry {
  userId: string;
  workspaceId: string | null;
  actionId: string;
  actionName: string | null;
  startedAt: Date;
  endedAt: Date;
}

export class TimeEntryService {
  constructor(private readonly db: PrismaClient) {}

  /**
   * Start a new TimeEntry. If a running entry already exists for the user,
   * silently auto-stop it inside the same transaction before attaching/creating.
   *
   * Two modes:
   *  - `actionId` provided → attach a TimeEntry to that existing Action (inherits
   *     its projectId/workspaceId). Throws NOT_FOUND if it doesn't exist.
   *  - `ticketId` provided → attach to the person's timer Action on that
   *    Ticket (see `findOrCreateTicketAction`); the typed title is the note.
   *  - otherwise → create a new Action with the typed title (or
   *    "Untitled") and the explicit projectId/workspaceId, then attach.
   *
   * Access enforcement is performed at the router layer where the user identity
   * and tRPC error idioms live; the service trusts its caller for v1.
   */
  async start(input: StartInput): Promise<TimeEntryWithAction> {
    const { created, autoStopped } = await this.db.$transaction(async (tx) => {
      const stopped = await this.autoStopRunning(tx, input.userId, input.agentActing ?? false);

      let actionId: string;
      let workspaceId: string | null;

      if (input.actionId) {
        const existing = await tx.action.findUnique({
          where: { id: input.actionId },
          select: { id: true, workspaceId: true },
        });
        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Action not found",
          });
        }
        actionId = existing.id;
        workspaceId = existing.workspaceId;
      } else if (input.ticketId) {
        const ticketAction = await this.findOrCreateTicketAction(tx, input.userId, input.ticketId);
        actionId = ticketAction.id;
        workspaceId = ticketAction.workspaceId;
      } else {
        const title = (input.typedTitle ?? "").trim() || "Untitled";
        const created = await tx.action.create({
          data: {
            name: title,
            createdById: input.userId,
            projectId: input.projectId ?? null,
            workspaceId: input.workspaceId ?? null,
            status: "ACTIVE",
            priority: "Quick",
            source: "plugin",
          },
          select: { id: true, workspaceId: true },
        });
        actionId = created.id;
        workspaceId = created.workspaceId;
      }

      const entry = await tx.timeEntry.create({
        data: {
          userId: input.userId,
          actionId,
          workspaceId,
          source: "plugin",
          startedAt: new Date(),
          ...(input.agentActing ? { status: "PROPOSED" as const } : {}),
          ...(input.ticketId ? { note: input.typedTitle?.trim() || null } : {}),
        },
        include: {
          action: {
            select: {
              id: true,
              name: true,
              projectId: true,
              workspaceId: true,
            },
          },
        },
      });

      return { created: entry, autoStopped: stopped };
    });

    // Starting a new timer silently completes any prior running one — surface
    // that auto-stopped entry in the activity feed too, so no recorded time is
    // lost from the feed. Emitted post-commit on the non-transactional client.
    if (autoStopped) await this.recordTracked(autoStopped);

    return created;
  }

  /**
   * The person's timer Action on a Ticket: the newest ACTIVE one the plugin
   * created for them there, else a new one named after the Ticket. Actions
   * made any other way (by hand, by an agent) are never reused, so the timer
   * can't pile time onto someone's real task. NOT_FOUND for a missing Ticket;
   * access is the router's job.
   *
   * A transaction-scoped advisory lock on (person, ticket) serialises the
   * find-then-create, so a double-clicked Play or two open popups can't each
   * create an Action and strand one.
   */
  private async findOrCreateTicketAction(
    tx: Db,
    userId: string,
    ticketId: string,
  ): Promise<{ id: string; workspaceId: string | null }> {
    const ticket = await tx.ticket.findUnique({
      where: { id: ticketId },
      select: { id: true, title: true, product: { select: { workspaceId: true } } },
    });
    if (!ticket) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Ticket not found" });
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`timer-ticket-action:${userId}:${ticketId}`}))`;
    const existing = await tx.action.findFirst({
      where: { ticketId, createdById: userId, source: "plugin", status: "ACTIVE" },
      orderBy: { createdAt: "desc" },
      select: { id: true, workspaceId: true },
    });
    if (existing) return existing;
    return tx.action.create({
      data: {
        name: ticket.title,
        createdById: userId,
        ticketId,
        workspaceId: ticket.product.workspaceId,
        status: "ACTIVE",
        priority: "Quick",
        source: "plugin",
      },
      select: { id: true, workspaceId: true },
    });
  }

  /**
   * Create a completed entry with explicit bounds. Unlike `start` this never
   * calls `autoStopRunning`: a worklog written the next morning must not stop
   * a Timer the owner is running right now.
   *
   * `workspaceId` is inherited from the Action. `Action.timeSpentMins` is
   * incremented — and the `time_entry` activity event emitted — only for
   * `CONFIRMED` entries; Proposed time is not a happening yet (ADR-0061).
   *
   * Throws BAD_REQUEST when `endedAt <= startedAt`, NOT_FOUND for a missing
   * Action. Access is the router's job (owner-scoped, see timeEntryRouter).
   */
  async create(input: CreateInput): Promise<TimeEntryWithAction> {
    if (input.endedAt.getTime() <= input.startedAt.getTime()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "endedAt must be after startedAt",
      });
    }
    if (input.sourceRef) {
      await this.assertSourceRefFree(input.userId, input.sourceRef);
    }

    const created = await this.db.$transaction(async (tx) => {
      const action = await tx.action.findUnique({
        where: { id: input.actionId },
        select: { id: true, workspaceId: true },
      });
      if (!action) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Action not found" });
      }

      const entry = await tx.timeEntry.create({
        data: {
          userId: input.userId,
          actionId: action.id,
          workspaceId: action.workspaceId,
          startedAt: input.startedAt,
          endedAt: input.endedAt,
          source: input.source,
          status: input.status,
          sourceRef: input.sourceRef ?? null,
          note: input.note ?? null,
          createdByAgentId: input.createdByAgentId ?? null,
          placementConfidence: input.placementConfidence ?? null,
        },
        include: {
          action: {
            select: {
              id: true,
              name: true,
              projectId: true,
              workspaceId: true,
            },
          },
        },
      });

      if (input.status === "CONFIRMED") {
        const mins = durationMinutes(input.startedAt, input.endedAt);
        if (mins > 0) {
          await tx.action.update({
            where: { id: action.id },
            data: { timeSpentMins: { increment: mins } },
          });
        }
      }

      return entry;
    });

    if (created.status === "CONFIRMED") {
      await this.recordTracked({
        userId: created.userId,
        workspaceId: created.workspaceId,
        actionId: created.actionId,
        actionName: created.action.name,
        startedAt: created.startedAt,
        endedAt: created.endedAt!,
      });
    }

    return created;
  }

  /**
   * Idempotent write keyed on `(userId, sourceRef)` — the Daily worklog's
   * re-run path — with manual time applied first (`reconcile.ts`):
   *
   *  - a CONFIRMED row already carries this ref (or a piece of it) → "left";
   *    confirmed entries are never re-touched (decision 2026-09-12)
   *  - manual time on the SAME Action overlaps → "merged": nothing is
   *    written, the manual entries' notes gain the conversation reference,
   *    and any earlier proposed rows for this ref are removed
   *  - otherwise the proposal (clipped by manual time on other Actions, see
   *    `reconcileProposed`) is written as one or more pieces, each keyed by
   *    the ref (`<ref>#a`, `<ref>#b` when split); existing PROPOSED pieces
   *    are updated in place and stale ones removed → "created"/"updated",
   *    or "dropped" when nothing remains
   *
   * Reconciliation applies to Proposed time only: a human logging a
   * CONFIRMED entry with a ref is writing manual time, not a proposal.
   * Manual entries never have their start, end, Action or owner changed.
   */
  async upsertBySourceRef(
    input: CreateInput & { sourceRef: string },
  ): Promise<UpsertResult> {
    if (input.endedAt.getTime() <= input.startedAt.getTime()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "endedAt must be after startedAt",
      });
    }
    const { userId, sourceRef } = input;

    const foreign = await this.db.timeEntry.findFirst({
      where: { sourceRef, userId: { not: userId } },
      select: { id: true },
    });
    if (foreign) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This sourceRef is already claimed by another user",
      });
    }

    // Every row this ref has produced before: the ref itself and its pieces.
    const family = await this.db.timeEntry.findMany({
      where: {
        userId,
        OR: [{ sourceRef }, { sourceRef: { startsWith: `${sourceRef}#` } }],
      },
      include: ACTION_INCLUDE,
    });
    const confirmed = family.find((row) => row.status === "CONFIRMED");
    if (confirmed) {
      return { entry: confirmed, outcome: "left", pieces: [], mergedInto: [] };
    }

    let pieces: ProposedPiece[] = [
      {
        actionId: input.actionId,
        startMs: input.startedAt.getTime(),
        endMs: input.endedAt.getTime(),
        sourceRef,
      },
    ];

    if (input.status === "PROPOSED") {
      const manual = await this.db.timeEntry.findMany({
        where: {
          userId,
          source: { in: MANUAL_SOURCES },
          startedAt: { lt: input.endedAt },
          OR: [{ endedAt: null }, { endedAt: { gt: input.startedAt } }],
        },
        select: { id: true, actionId: true, startedAt: true, endedAt: true, note: true },
      });
      const now = Date.now();
      const verdict = reconcileProposed(
        await this.yieldForgottenTimers(userId, manual, pieces[0]!, family, input, now),
        pieces[0]!,
      );

      if (verdict.kind === "merge") {
        // The only write the routine may make to manual time: provenance.
        for (const id of verdict.mergeInto) {
          const target = manual.find((m) => m.id === id)!;
          await this.db.timeEntry.update({
            where: { id },
            data: { note: appendReference(target.note, sourceRef) },
          });
        }
        if (family.length > 0) {
          await this.db.timeEntry.deleteMany({
            where: { id: { in: family.map((row) => row.id) } },
          });
        }
        return { entry: null, outcome: "merged", pieces: [], mergedInto: verdict.mergeInto };
      }
      pieces = verdict.pieces;
    }

    const keep = new Set(pieces.map((piece) => piece.sourceRef));
    const stale = family.filter((row) => !keep.has(row.sourceRef ?? ""));
    if (stale.length > 0) {
      await this.db.timeEntry.deleteMany({
        where: { id: { in: stale.map((row) => row.id) } },
      });
    }
    if (pieces.length === 0) {
      return { entry: null, outcome: "dropped", pieces: [], mergedInto: [] };
    }

    const action = await this.db.action.findUnique({
      where: { id: input.actionId },
      select: { id: true, workspaceId: true },
    });
    if (!action) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Action not found" });
    }

    const written: TimeEntryWithAction[] = [];
    let updatedAny = false;
    for (const piece of pieces) {
      const existing = family.find((row) => row.sourceRef === piece.sourceRef);
      if (existing) {
        updatedAny = true;
        written.push(
          await this.db.timeEntry.update({
            where: { id: existing.id },
            data: {
              actionId: action.id,
              workspaceId: action.workspaceId,
              startedAt: new Date(piece.startMs),
              endedAt: new Date(piece.endMs),
              source: input.source,
              note: input.note ?? null,
              createdByAgentId: input.createdByAgentId ?? null,
              // A re-run re-states its confidence; a placement that got weaker
              // must stop being eligible for auto-confirm.
              placementConfidence: input.placementConfidence ?? null,
            },
            include: ACTION_INCLUDE,
          }),
        );
      } else {
        written.push(
          await this.create({
            ...input,
            startedAt: new Date(piece.startMs),
            endedAt: new Date(piece.endMs),
            sourceRef: piece.sourceRef,
          }),
        );
      }
    }
    return {
      entry: written[0] ?? null,
      outcome: updatedAny ? "updated" : "created",
      pieces: written,
      mergedInto: [],
    };
  }

  /**
   * Manual time always wins — except a Timer left running through a long
   * quiet stretch (decision 2026-11-29): it beats worklog time only until the
   * person's first entry on another Action, judged against all their other
   * entries plus this proposal. The manual entry itself is never edited; this
   * only shortens the interval the reconcile treats as authoritative.
   */
  private async yieldForgottenTimers(
    userId: string,
    manual: Array<{ id: string; actionId: string; startedAt: Date; endedAt: Date | null }>,
    proposal: { actionId: string; startMs: number; endMs: number },
    family: Array<{ id: string }>,
    input: { source: string },
    now: number,
  ): Promise<ManualInterval[]> {
    const intervals = manual.map((m) => ({
      id: m.id,
      actionId: m.actionId,
      startMs: m.startedAt.getTime(),
      endMs: m.endedAt?.getTime() ?? now,
    }));
    // Only an entry at least as long as the quiet stretch can contain one —
    // the common case (no long Timer) costs no extra query.
    const quietMs = FORGOTTEN_QUIET_MINUTES * 60_000;
    if (!intervals.some((m) => m.endMs - m.startMs >= quietMs)) return intervals;

    const spanStart = new Date(Math.min(...intervals.map((m) => m.startMs)));
    const spanEnd = new Date(Math.max(...intervals.map((m) => m.endMs)));
    const others = await this.db.timeEntry.findMany({
      where: {
        userId,
        id: { notIn: [...intervals.map((m) => m.id), ...family.map((row) => row.id)] },
        startedAt: { lt: spanEnd },
        OR: [{ endedAt: null }, { endedAt: { gt: spanStart } }],
      },
      select: { id: true, actionId: true, source: true, startedAt: true, endedAt: true },
    });
    const spans: SpanEntry[] = [
      ...intervals.map((m) => ({ ...m, source: "manual" })),
      ...others.map((o) => ({
        id: o.id,
        actionId: o.actionId,
        source: o.source,
        startMs: o.startedAt.getTime(),
        endMs: o.endedAt?.getTime() ?? now,
      })),
      { id: "proposal", actionId: proposal.actionId, source: input.source, startMs: proposal.startMs, endMs: proposal.endMs },
    ];

    return intervals.flatMap((m) => {
      const verdict = judgeForgottenTimer({ ...m, source: "manual" }, spans);
      if (verdict.cutoffMs === null || verdict.cutoffMs >= m.endMs) return [m];
      return verdict.cutoffMs > m.startMs ? [{ ...m, endMs: verdict.cutoffMs }] : [];
    });
  }

  /**
   * Confirm a day: every PROPOSED entry of the owner's whose start falls in
   * `[dayStart, dayEnd)` becomes CONFIRMED and each affected Action's
   * `timeSpentMins` is incremented ONCE by the sum of its newly-confirmed
   * durations, all in one transaction; one `time_entry` activity event per
   * entry is emitted after commit. Confirmation is the only path that moves
   * spent time for Proposed time (ADR-0061). A day with nothing proposed
   * returns `{ confirmed: 0 }`, not an error. Human-only at the router.
   */
  async confirmDay(input: {
    userId: string;
    dayStart: Date;
    dayEnd: Date;
    workspaceId?: string | null;
  }): Promise<{ confirmed: number }> {
    return this.confirmWhere({
      userId: input.userId,
      startedAt: { gte: input.dayStart, lt: input.dayEnd },
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    });
  }

  /**
   * Auto-confirm (ADR-0088): for every person who opted in (`User.timeAutoConfirm`),
   * confirm their Proposed Daily worklog time that an agent placed at **high**
   * confidence on an Action that still has a Ticket or Project, and that nobody
   * has touched for 48 hours. Same effects as `confirmDay` (spent time, activity),
   * plus `autoConfirmedAt` so the day view can tell it apart from a person's
   * confirmation. Called by the hourly cron; never by an agent principal.
   */
  async autoConfirmDue(input: {
    now: Date;
  }): Promise<{ users: number; confirmed: number; failedUserIds: string[] }> {
    const cutoff = new Date(input.now.getTime() - AUTO_CONFIRM_AFTER_MS);
    const users = await this.db.user.findMany({
      where: { timeAutoConfirm: true },
      select: { id: true },
    });
    let confirmed = 0;
    const failedUserIds: string[] = [];
    for (const user of users) {
      // One person's failure (a CONFLICT from a concurrent edit, a bad row)
      // must not skip everyone after them; their entries retry next hour.
      try {
        confirmed += await this.autoConfirmUser(user.id, cutoff, input.now);
      } catch (error) {
        failedUserIds.push(user.id);
        console.error(`[autoConfirmDue] user ${user.id} failed:`, error);
      }
    }
    return { users: users.length, confirmed, failedUserIds };
  }

  private async autoConfirmUser(userId: string, cutoff: Date, now: Date): Promise<number> {
    const result = await this.confirmWhere(
      {
        userId,
        // Worklog sessions and attended Meetings: both are the worklog's Proposed time.
        source: { in: AUTO_CONFIRM_SOURCES },
        placementConfidence: "high",
        createdByAgentId: { not: null },
        updatedAt: { lte: cutoff },
        action: { OR: [{ ticketId: { not: null } }, { projectId: { not: null } }] },
      },
      { autoConfirmedAt: now },
    );
    return result.confirmed;
  }

  /**
   * Confirm every completed PROPOSED entry matching `where`: status flips to
   * CONFIRMED, each affected Action's `timeSpentMins` is incremented ONCE by the
   * sum of its newly-confirmed durations, all in one transaction; one
   * `time_entry` activity event per entry is emitted after commit.
   */
  private async confirmWhere(
    where: Prisma.TimeEntryWhereInput,
    extra: Prisma.TimeEntryUpdateManyMutationInput = {},
  ): Promise<{ confirmed: number }> {
    const confirmedRows = await this.db.$transaction(async (tx) => {
      const rows = await tx.timeEntry.findMany({
        where: { ...where, status: "PROPOSED", endedAt: { not: null } },
        include: { action: { select: { name: true } } },
      });
      if (rows.length === 0) return rows;

      // Write only the versions just read: if a person confirmed or edited a
      // row, or a worklog re-run moved it or lowered its confidence, since the
      // read, its `updatedAt` no longer matches and nothing is confirmed —
      // so spent time is never counted twice or from a stale Action/duration.
      const flipped = await tx.timeEntry.updateMany({
        where: {
          status: "PROPOSED",
          OR: rows.map((row) => ({ id: row.id, updatedAt: row.updatedAt })),
        },
        data: { ...extra, status: "CONFIRMED" },
      });
      if (flipped.count !== rows.length) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Some entries changed while being confirmed; try again",
        });
      }

      const minutesByAction = new Map<string, number>();
      for (const row of rows) {
        const mins = durationMinutes(row.startedAt, row.endedAt!);
        minutesByAction.set(row.actionId, (minutesByAction.get(row.actionId) ?? 0) + mins);
      }
      for (const [actionId, mins] of minutesByAction) {
        if (mins > 0) {
          await tx.action.update({
            where: { id: actionId },
            data: { timeSpentMins: { increment: mins } },
          });
        }
      }
      return rows;
    });

    for (const row of confirmedRows) {
      await this.recordTracked({
        userId: row.userId,
        workspaceId: row.workspaceId,
        actionId: row.actionId,
        actionName: row.action.name,
        startedAt: row.startedAt,
        endedAt: row.endedAt!,
      });
    }
    return { confirmed: confirmedRows.length };
  }

  /**
   * One day's report for the owner: every entry touching `[dayStart, dayEnd)`
   * joined to its Action, Ticket, Project and Product, with attention,
   * session and agent-run minutes and the overlap-split roll-ups
   * (`dayReport.ts`). One `findMany` with the Action join plus one product
   * name lookup; the sweep runs in memory.
   */
  async dayReport(input: {
    userId: string;
    dayStart: Date;
    dayEnd: Date;
    workspaceId?: string | null;
  }): Promise<DayReport> {
    const rows = await this.db.timeEntry.findMany({
      where: {
        userId: input.userId,
        startedAt: { lt: input.dayEnd },
        OR: [{ endedAt: null }, { endedAt: { gt: input.dayStart } }],
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      },
      orderBy: { startedAt: "asc" },
      include: {
        action: {
          select: {
            id: true,
            name: true,
            projectId: true,
            ticketId: true,
            project: { select: { id: true, name: true, productId: true } },
            ticket: {
              select: { id: true, number: true, shortId: true, title: true, productId: true },
            },
          },
        },
      },
    });

    const productIds = new Set<string>();
    for (const row of rows) {
      const id = row.action.ticket?.productId ?? row.action.project?.productId;
      if (id) productIds.add(id);
    }
    const products =
      productIds.size > 0
        ? await this.db.product.findMany({
            where: { id: { in: [...productIds] } },
            select: { id: true, name: true },
          })
        : [];

    // A manual entry that began before the day (an overnight Timer) is judged
    // against the person's entries since it began, not only today's: its
    // "first switch" may have been yesterday evening (decision 2026-11-29).
    const earliestManual = rows
      .filter((r) => (r.source === "plugin" || r.source === "manual") && r.startedAt < input.dayStart)
      .reduce<Date | null>((min, r) => (min === null || r.startedAt < min ? r.startedAt : min), null);
    const context =
      earliestManual === null
        ? []
        : await this.db.timeEntry.findMany({
            where: {
              userId: input.userId,
              id: { notIn: rows.map((r) => r.id) },
              startedAt: { lt: input.dayStart },
              endedAt: { gt: earliestManual },
            },
            select: { id: true, actionId: true, source: true, startedAt: true, endedAt: true },
          });

    return computeDayReport(rows, products, input.dayStart, input.dayEnd, new Date(), context);
  }

  /**
   * A range's report for the owner (`rangeReport.ts`): the day report's sweep
   * over each day `[boundaries[i], boundaries[i+1])`, totals as calendar time.
   * Loads ALL the owner's entries in the range, whatever `workspaceId`, because
   * a workspace's figure is its share of minutes it may have shared with
   * another. One `findMany` plus one product name lookup.
   */
  async rangeReport(input: {
    userId: string;
    boundaries: Date[];
    workspaceId?: string | null;
    confirmedOnly?: boolean;
    split?: TimeSplit;
  }): Promise<RangeReport> {
    const rangeStart = input.boundaries[0]!;
    const rangeEnd = input.boundaries[input.boundaries.length - 1]!;
    const rows = await this.db.timeEntry.findMany({
      where: {
        userId: input.userId,
        startedAt: { lt: rangeEnd },
        OR: [{ endedAt: null }, { endedAt: { gt: rangeStart } }],
      },
      orderBy: { startedAt: "asc" },
      include: { action: { select: REPORT_ACTION_SELECT } },
    });
    const products = await this.productsOf(rows);

    return computeRangeReport(rows, products, input.boundaries, {
      workspaceId: input.workspaceId ?? null,
      confirmedOnly: input.confirmedOnly ?? false,
      split: input.split,
    });
  }

  /**
   * Stop the currently running entry (or the entry identified by `entryId`).
   * Stamps `endedAt = now()` (clamped to never precede `startedAt`) and
   * increments the parent Action's denormalized `timeSpentMins`.
   *
   * A Timer entry counts as the person's time only when a person both
   * started and stopped it. Under `agentActing` (Zoe acting for the person,
   * ADR-0070) the stopped entry becomes `PROPOSED`, and a `PROPOSED` entry
   * (one an agent started) stays so whoever stops it: neither moves
   * `timeSpentMins` or reaches the activity feed until the person confirms
   * the day (ADR-0061). Timer entries carry no `sourceRef`, so the Daily
   * worklog never overwrites them.
   *
   * Throws NOT_FOUND if nothing is running and no entryId was provided.
   * Throws FORBIDDEN if entryId belongs to a different user.
   * Throws BAD_REQUEST if the entry is already stopped.
   */
  async stop(input: StopInput): Promise<TimeEntryWithAction> {
    const { result: updated, proposed } = await this.db.$transaction(async (tx) => {
      const entry = input.entryId
        ? await tx.timeEntry.findUnique({ where: { id: input.entryId } })
        : await tx.timeEntry.findFirst({
            where: { userId: input.userId, endedAt: null },
            orderBy: { startedAt: "desc" },
          });

      if (!entry) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No running timer to stop",
        });
      }

      if (entry.userId !== input.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Cannot stop another user's timer",
        });
      }

      if (entry.endedAt) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Timer is already stopped",
        });
      }

      const endedAt = safeEndedAt(entry.startedAt);
      const mins = durationMinutes(entry.startedAt, endedAt);
      const proposed = input.agentActing === true || entry.status === "PROPOSED";

      const result = await tx.timeEntry.update({
        where: { id: entry.id },
        data: { endedAt, ...(proposed ? { status: "PROPOSED" as const } : {}) },
        include: {
          action: {
            select: {
              id: true,
              name: true,
              projectId: true,
              workspaceId: true,
            },
          },
        },
      });

      if (mins > 0 && !proposed) {
        await tx.action.update({
          where: { id: entry.actionId },
          data: { timeSpentMins: { increment: mins } },
        });
      }

      return { result, proposed };
    });

    // Proposed time reaches the feed when the person confirms it (confirmDay).
    if (proposed) return updated;

    // Surface the completed recording in the activity feed. Post-commit and
    // fire-and-forget: a feed-write failure must never fail the user's stop.
    await this.recordTracked({
      userId: updated.userId,
      workspaceId: updated.workspaceId,
      actionId: updated.actionId,
      actionName: updated.action.name,
      startedAt: updated.startedAt,
      endedAt: updated.endedAt!,
    });

    return updated;
  }

  /**
   * Update a completed (or running) entry's start/end times and/or reassign
   * to a different Action. Keeps `Action.timeSpentMins` consistent:
   *
   *  - Running entries (endedAt is null pre-update AND post-update): no
   *    timeSpentMins delta — they haven't contributed yet.
   *  - Newly stopped (running → ended): increment by new duration on the
   *    (possibly new) action.
   *  - Newly resumed (ended → running): decrement by old duration on the old
   *    action; do not increment new action (running entries don't contribute).
   *  - Reassigned + completed: decrement old action by old duration,
   *    increment new action by new duration.
   *  - Range-edited + same action + completed: increment new action by
   *    (new − old) (signed; may be negative).
   *
   * Edit is confirmation (ADR-0061): a PROPOSED entry becomes CONFIRMED by
   * being edited, and since Proposed time never contributed to
   * `timeSpentMins`, its old duration counts as zero here — the arithmetic
   * below then simply adds the new duration. The Daily worklog will not touch
   * the entry again (`upsertBySourceRef` reports "left").
   *
   * `agentActing` (Zoe acting for the person, ADR-0070): she may correct
   * Proposed time, but the entry stays `PROPOSED` and still counts for
   * nothing until the person confirms it. CONFIRMED time is the person's own
   * record and is refused outright: turning it back into a proposal would
   * hand a confirmed worklog row back to `upsertBySourceRef` to overwrite
   * and lose the confirmed value, and keeping it CONFIRMED would move spent
   * time with no human act.
   *
   * Throws NOT_FOUND for missing entries, FORBIDDEN for other users' entries
   * and for CONFIRMED entries under `agentActing`, BAD_REQUEST when
   * `endedAt <= startedAt`.
   */
  async update(input: {
    userId: string;
    entryId: string;
    startedAt?: Date;
    endedAt?: Date | null;
    actionId?: string;
    agentActing?: boolean;
  }): Promise<TimeEntryWithAction> {
    return this.db.$transaction(async (tx) => {
      const existing = await tx.timeEntry.findUnique({
        where: { id: input.entryId },
      });
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Time entry not found" });
      }
      if (existing.userId !== input.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Cannot edit another user's time entry",
        });
      }
      if (input.agentActing) assertNotConfirmed(existing.status);

      const newStartedAt = input.startedAt ?? existing.startedAt;
      const newEndedAt =
        input.endedAt === undefined ? existing.endedAt : input.endedAt;
      const newActionId = input.actionId ?? existing.actionId;

      if (newEndedAt && newEndedAt.getTime() <= newStartedAt.getTime()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "endedAt must be after startedAt",
        });
      }

      // Compute old & new contributions to timeSpentMins. A PROPOSED entry
      // never contributed, so its baseline is zero — and one that stays
      // PROPOSED contributes nothing afterwards either.
      const wasProposed = existing.status === "PROPOSED";
      const confirms = wasProposed && !input.agentActing;
      const staysProposed = wasProposed && !confirms;
      const oldDurMins =
        existing.endedAt && !wasProposed
          ? durationMinutes(existing.startedAt, existing.endedAt)
          : 0;
      const newDurMins =
        newEndedAt && !staysProposed
          ? durationMinutes(newStartedAt, newEndedAt)
          : 0;

      // If reassigned, validate target action exists and inherit its workspaceId.
      let newWorkspaceId: string | null = existing.workspaceId;
      if (newActionId !== existing.actionId) {
        const target = await tx.action.findUnique({
          where: { id: newActionId },
          select: { id: true, workspaceId: true },
        });
        if (!target) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Target action not found",
          });
        }
        newWorkspaceId = target.workspaceId;
      }

      const updated = await tx.timeEntry.update({
        where: { id: input.entryId },
        data: {
          startedAt: newStartedAt,
          endedAt: newEndedAt,
          actionId: newActionId,
          workspaceId: newWorkspaceId,
          ...(confirms ? { status: "CONFIRMED" as const } : {}),
        },
        include: {
          action: {
            select: {
              id: true,
              name: true,
              projectId: true,
              workspaceId: true,
            },
          },
        },
      });

      // Resync timeSpentMins. Two-action case (reassignment) and one-action
      // case (range edit) collapse cleanly when old & new actions are equal.
      if (newActionId === existing.actionId) {
        const delta = newDurMins - oldDurMins;
        if (delta !== 0) {
          await tx.action.update({
            where: { id: existing.actionId },
            data: { timeSpentMins: { increment: delta } },
          });
        }
      } else {
        if (oldDurMins > 0) {
          await tx.action.update({
            where: { id: existing.actionId },
            data: { timeSpentMins: { decrement: oldDurMins } },
          });
        }
        if (newDurMins > 0) {
          await tx.action.update({
            where: { id: newActionId },
            data: { timeSpentMins: { increment: newDurMins } },
          });
        }
      }

      return updated;
    });
  }

  /**
   * Permanently delete a time entry. Decrements its action's
   * `timeSpentMins` by the entry's recorded duration (running entries — those
   * with no endedAt — contribute 0, and so does a PROPOSED entry, which never
   * counted; deleting one is its confirmation-and-removal in one step).
   *
   * `agentActing` (Zoe acting for the person, ADR-0070): she may discard
   * Proposed time, which never counted, and cancel a running Timer entry,
   * which counts nothing yet (operating the Timer, like `start`/`stop`). But
   * deleting completed CONFIRMED time would undo the person's confirmation
   * with no way back, so it is FORBIDDEN.
   */
  async delete(input: {
    userId: string;
    entryId: string;
    agentActing?: boolean;
  }): Promise<{ id: string }> {
    return this.db.$transaction(async (tx) => {
      const existing = await tx.timeEntry.findUnique({
        where: { id: input.entryId },
      });
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Time entry not found" });
      }
      if (existing.userId !== input.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Cannot delete another user's time entry",
        });
      }
      if (input.agentActing && existing.endedAt) assertNotConfirmed(existing.status);

      const dur =
        existing.endedAt && existing.status !== "PROPOSED"
          ? durationMinutes(existing.startedAt, existing.endedAt)
          : 0;

      await tx.timeEntry.delete({ where: { id: input.entryId } });

      if (dur > 0) {
        await tx.action.update({
          where: { id: existing.actionId },
          data: { timeSpentMins: { decrement: dur } },
        });
      }

      return { id: input.entryId };
    });
  }

  async getActive(input: GetActiveInput): Promise<TimeEntryWithAction | null> {
    return this.db.timeEntry.findFirst({
      where: { userId: input.userId, endedAt: null },
      orderBy: { startedAt: "desc" },
      include: {
        action: {
          select: {
            id: true,
            name: true,
            projectId: true,
            workspaceId: true,
          },
        },
      },
    });
  }

  /**
   * Entries for the user that intersect the given date range. Used by the
   * calendar to render TimeEntry blocks alongside scheduled-action blocks.
   *
   * An entry is included when `startedAt < endDate` AND `(endedAt > startDate
   * OR endedAt IS NULL)` — the standard overlap test treating a running entry
   * as open-ended. Workspace filter optional.
   */
  async listByDateRange(input: {
    userId: string;
    startDate: Date;
    endDate: Date;
    workspaceId?: string | null;
  }): Promise<TimeEntryWithAction[]> {
    return this.db.timeEntry.findMany({
      where: {
        userId: input.userId,
        startedAt: { lt: input.endDate },
        OR: [
          { endedAt: null },
          { endedAt: { gt: input.startDate } },
        ],
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      },
      orderBy: { startedAt: "asc" },
      include: {
        action: {
          select: {
            id: true,
            name: true,
            projectId: true,
            workspaceId: true,
          },
        },
      },
    });
  }

  /**
   * Most-recent COMPLETED entries for the user, newest first. Used by the
   * plugin's history tab; never includes a running entry (those live on the
   * Track Time tab via `getActive`).
   */
  async listRecent(input: {
    userId: string;
    limit?: number;
  }): Promise<TimeEntryWithAction[]> {
    const take = Math.min(Math.max(input.limit ?? 20, 1), 100);
    return this.db.timeEntry.findMany({
      where: { userId: input.userId, endedAt: { not: null } },
      // "Most recent completed" = sorted by when it ended, not when it started:
      // a long-running timer started earlier may still have ended last.
      orderBy: { endedAt: "desc" },
      take,
      include: {
        action: {
          select: {
            id: true,
            name: true,
            projectId: true,
            workspaceId: true,
          },
        },
      },
    });
  }

  /**
   * The user's own entries on one Action, newest first, running ones
   * included. Used by the action editor's Time section to list the pieces of
   * time logged against the Action so each can be edited in place. Only the
   * caller's entries: other people's time on a shared Action is theirs.
   */
  async listByAction(input: {
    userId: string;
    actionId: string;
    limit?: number;
  }): Promise<TimeEntryWithAction[]> {
    const take = Math.min(Math.max(input.limit ?? 50, 1), 200);
    return this.db.timeEntry.findMany({
      where: { userId: input.userId, actionId: input.actionId },
      orderBy: { startedAt: "desc" },
      take,
      include: ACTION_INCLUDE,
    });
  }

  /**
   * Everyone's time on one Project's Actions, in total and per person — the
   * project Time tab. The caller's right to see it is checked by the router;
   * the arithmetic lives in `projectTimeReport.ts`.
   */
  async projectReport(input: { projectId: string }): Promise<ProjectTimeReport> {
    return this.reportFor({ action: { projectId: input.projectId } });
  }

  /** Everyone's time on a Ticket: the entries on its Actions. */
  async ticketReport(input: { ticketId: string }): Promise<ProjectTimeReport> {
    return this.reportFor({ action: { ticketId: input.ticketId } });
  }

  /** Everyone's time on a Feature: the entries on its Tickets' Actions. */
  async featureReport(input: { featureId: string }): Promise<ProjectTimeReport> {
    return this.reportFor({ action: { ticket: { is: { featureId: input.featureId } } } });
  }

  /**
   * Everyone's time IN a Cycle: entries that started inside its window,
   * `[startDate, endDate)` as in `currentCycle.ts`, on tickets of the cycle's
   * product (any product in the workspace for a legacy workspace-shared
   * cycle). Deliberately not grouped by `ticket.cycleId`: a ticket that
   * rolls over moves its cycleId, and would drag earlier hours with it. A
   * cycle without both dates has no window, so it reports nothing.
   */
  async cycleReport(input: {
    productId: string | null;
    workspaceId: string;
    startDate: Date | null;
    endDate: Date | null;
  }): Promise<ProjectTimeReport> {
    if (!input.startDate || !input.endDate) return computeProjectTimeReport([]);
    return this.reportFor({
      startedAt: { gte: input.startDate, lt: input.endDate },
      action: {
        ticket: {
          is: input.productId
            ? { productId: input.productId }
            : { product: { workspaceId: input.workspaceId } },
        },
      },
    });
  }

  /**
   * Workspace Time (`/w/<slug>/time`): each person's share of the range in
   * this workspace, as their own `/time` computes it, plus the team's total.
   * Everyone with an entry in the workspace touching the range is included;
   * their entries in OTHER workspaces are loaded too, only because a shared
   * minute is split between workspaces (`rangeReport.ts`) — the report
   * returns this workspace's share alone. The caller's right to see it
   * (owner or admin) is checked by the router.
   */
  async workspaceRangeReport(input: {
    workspaceId: string;
    boundaries: Date[];
    split?: TimeSplit;
  }): Promise<WorkspaceTimeReport> {
    const rangeStart = input.boundaries[0]!;
    const rangeEnd = input.boundaries[input.boundaries.length - 1]!;
    const touchesRange = {
      startedAt: { lt: rangeEnd },
      OR: [{ endedAt: null }, { endedAt: { gt: rangeStart } }],
    } satisfies Prisma.TimeEntryWhereInput;

    const [loggers, memberCount] = await Promise.all([
      this.db.timeEntry.findMany({
        where: { workspaceId: input.workspaceId, ...touchesRange },
        distinct: ["userId"],
        select: { userId: true },
      }),
      this.db.workspaceUser.count({
        where: { workspaceId: input.workspaceId, user: { isAgent: false } },
      }),
    ]);
    const userIds = loggers.map((l) => l.userId);
    if (userIds.length === 0) {
      return computeWorkspaceTimeReport({
        workspaceId: input.workspaceId,
        rows: [],
        products: [],
        users: [],
        boundaries: input.boundaries,
        memberCount,
        split: input.split,
      });
    }

    const [rows, users] = await Promise.all([
      this.db.timeEntry.findMany({
        where: { userId: { in: userIds }, ...touchesRange },
        orderBy: { startedAt: "asc" },
        include: { action: { select: REPORT_ACTION_SELECT } },
      }),
      this.db.user.findMany({
        where: { id: { in: userIds } },
        select: {
          id: true,
          name: true,
          image: true,
          handle: true,
          // Someone removed from the workspace keeps their entries here.
          workspaceMemberships: { where: { workspaceId: input.workspaceId }, select: { userId: true } },
        },
      }),
    ]);

    return computeWorkspaceTimeReport({
      workspaceId: input.workspaceId,
      rows,
      products: await this.productsOf(rows),
      users: users.map(({ workspaceMemberships, ...u }) => ({
        ...u,
        isMember: workspaceMemberships.length > 0,
      })),
      boundaries: input.boundaries,
      memberCount,
      split: input.split,
    });
  }

  /** The Products a report's rows reach through their Ticket or Project. */
  private async productsOf(
    rows: Array<{ action: { ticket: { productId: string } | null; project: { productId: string | null } | null } }>,
  ): Promise<Array<{ id: string; name: string }>> {
    const productIds = new Set<string>();
    for (const row of rows) {
      const id = row.action.ticket?.productId ?? row.action.project?.productId;
      if (id) productIds.add(id);
    }
    if (productIds.size === 0) return [];
    return this.db.product.findMany({
      where: { id: { in: [...productIds] } },
      select: { id: true, name: true },
    });
  }

  /** Every entry matching `where`, summed (see `computeProjectTimeReport`). */
  private async reportFor(where: Prisma.TimeEntryWhereInput): Promise<ProjectTimeReport> {
    const rows = await this.db.timeEntry.findMany({
      where,
      select: {
        userId: true,
        startedAt: true,
        endedAt: true,
        source: true,
        status: true,
        user: { select: { id: true, name: true, image: true } },
      },
    });
    return computeProjectTimeReport(rows);
  }

  /**
   * Internal: a `sourceRef` names one conversation segment, which belongs to
   * exactly one person. A ref already held by ANOTHER user is a CONFLICT (two
   * owners cannot both claim the same segment), and so is a ref this user
   * already holds when the caller asked to *create* rather than upsert — the
   * `(userId, sourceRef)` unique index would reject it anyway; this turns the
   * P2002 into a readable error before the write.
   */
  private async assertSourceRefFree(userId: string, sourceRef: string): Promise<void> {
    const holder = await this.db.timeEntry.findFirst({
      where: { sourceRef },
      select: { userId: true },
    });
    if (!holder) return;
    throw new TRPCError({
      code: "CONFLICT",
      message:
        holder.userId === userId
          ? "A time entry with this sourceRef already exists; use upsertBySourceRef to update it"
          : "This sourceRef is already claimed by another user",
    });
  }

  /**
   * Internal: stamp endedAt on any currently-running entry for this user and
   * resync the parent Action's timeSpentMins. Used by `start` to enforce the
   * single-timer-per-user invariant. Returns the completed entry's data (so the
   * caller can emit a `time_entry` activity event after commit), or null when
   * nothing was running or the stopped entry is Proposed time — an agent
   * started it, or an agent's start stopped it (`agentActing`); see `stop`.
   */
  private async autoStopRunning(
    tx: Db,
    userId: string,
    agentActing: boolean,
  ): Promise<CompletedEntry | null> {
    const running = await tx.timeEntry.findFirst({
      where: { userId, endedAt: null },
      orderBy: { startedAt: "desc" },
      include: { action: { select: { name: true } } },
    });
    if (!running) return null;

    // Must always stamp endedAt: leaving the entry running would let the
    // subsequent create() violate the one-running-timer-per-user unique index.
    const endedAt = safeEndedAt(running.startedAt);
    const mins = durationMinutes(running.startedAt, endedAt);
    const proposed = agentActing || running.status === "PROPOSED";

    await tx.timeEntry.update({
      where: { id: running.id },
      data: { endedAt, ...(proposed ? { status: "PROPOSED" as const } : {}) },
    });

    if (proposed) return null;

    if (mins > 0) {
      await tx.action.update({
        where: { id: running.actionId },
        data: { timeSpentMins: { increment: mins } },
      });
    }

    return {
      userId: running.userId,
      workspaceId: running.workspaceId,
      actionId: running.actionId,
      actionName: running.action.name,
      startedAt: running.startedAt,
      endedAt,
    };
  }

  /**
   * Emit a `time_entry` activity event for a just-completed recording so it
   * shows up in the workspace + aggregated activity feeds. The Action name
   * rides in metadata as the entity reference; the recorded duration rides in
   * `durationMins` for future enrichment. The Action id is the entityId so the
   * row can link to the task it tracked.
   *
   * Skipped for entries with no workspace (recordActivity requires a
   * workspaceId — personal/no-workspace timers can't appear in a workspace
   * feed). Fire-and-forget: instrumentation must never break a stop/start.
   */
  private async recordTracked(entry: CompletedEntry): Promise<void> {
    if (!entry.workspaceId) return;
    const durationMins = durationMinutes(entry.startedAt, entry.endedAt);
    await recordActivity(this.db, {
      workspaceId: entry.workspaceId,
      userId: entry.userId,
      entityType: "time_entry",
      entityId: entry.actionId,
      action: "created",
      metadata: { title: entry.actionName ?? "Untitled", durationMins },
    }).catch(() => {
      /* instrumentation failure is non-fatal */
    });
  }
}

/**
 * Safe `endedAt` for stopping a timer: always strictly after `startedAt`.
 * The DB enforces `endedAt > startedAt` (CHECK constraint), so a near-instant
 * stop or residual app/DB clock skew clamps up to startedAt + 1ms rather than
 * landing at-or-before startedAt and failing.
 */
export function safeEndedAt(startedAt: Date): Date {
  const now = new Date();
  return now.getTime() > startedAt.getTime()
    ? now
    : new Date(startedAt.getTime() + 1);
}

export function durationMinutes(startedAt: Date, endedAt: Date): number {
  const ms = endedAt.getTime() - startedAt.getTime();
  if (ms <= 0) return 0;
  return Math.round(ms / 60000);
}

export type { TimeEntry };
