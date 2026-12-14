/**
 * Required approvers on a Decision (ADR-0090).
 *
 * This module owns every approval rule: who may be named, who may answer,
 * when approvals are open, what an answer does, and what "waiting on" means.
 * `decisionService` and the `decision` router call it and hold no approval
 * logic of their own.
 *
 * Like `decisionService`, it trusts the ids it is given: the router runs the
 * resolver check (`ensureDecisionAccess`) before calling in. The rules that
 * are about approval itself, such as "only a named approver answers" and
 * "only a person approves", are held here so no caller can skip them.
 */

import type { DecisionApprovalState, DecisionStatus, Prisma, PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import type { Principal } from "~/server/services/access/principal";
// Imported from the resolver modules rather than the access barrel: the
// barrel pulls in the Prisma singleton at module load.
import {
  canEditDecision,
  canViewDecision,
  getDecisionAccess,
  type DecisionAccessSubject,
} from "~/server/services/access/resolvers/decisionResolver";
import type { WorkspaceRole } from "~/server/services/access/types";
import { recordActivity } from "~/server/services/activity/recordActivity";
import { NOTIFICATION_CATEGORIES } from "~/server/services/notifications/emit/constants";
import { emitAfterResponse } from "~/server/services/notifications/emit/emitAfterResponse";
// Type only: the module itself is loaded on first use (`loadEmitNotification`).
import type { emitNotification as emitNotificationFn } from "~/server/services/notifications/emit/emitNotification";
import type { DecisionApprovalSubject } from "~/server/services/notifications/emit/types";

type EmitNotification = typeof emitNotificationFn;
import { formatDecisionLabel } from "~/lib/decision-label";
import { addWorkingDays } from "~/lib/working-days";
import { filterWorkspaceMembers } from "~/server/services/access/resolvers/workspaceResolver";
import {
  activityTitle,
  isAgentActing,
  recordDecisionStatusChange,
} from "~/server/services/decisions/decisionLifecycle";

/** Who to name: a workspace member, or a Position. */
export type ApproverRef = { userId: string; positionId?: undefined } | { positionId: string; userId?: undefined };

export type ApprovalResponse = "APPROVE" | "DECLINE";

/** The columns every approval rule reads from a `DecisionApprover` row. */
export const approverRowSelect = {
  id: true,
  decisionId: true,
  userId: true,
  positionId: true,
  label: true,
  state: true,
  respondedAt: true,
  comment: true,
  requestedAt: true,
  addedById: true,
  respondedBy: { select: { id: true, name: true } },
  // A Position is resolved to its holders when the row is read, never when
  // it is named: a new holder inherits the approval and the old one loses it.
  position: {
    select: {
      id: true,
      holders: {
        select: { workspaceUser: { select: { userId: true, user: { select: { isAgent: true } } } } },
      },
    },
  },
} satisfies Prisma.DecisionApproverSelect;

export type ApproverRow = Prisma.DecisionApproverGetPayload<{ select: typeof approverRowSelect }>;

/** A row with the people who may answer it worked out. */
export interface ResolvedApprover extends ApproverRow {
  kind: "user" | "position" | "removed";
  /** The people who may answer this row today. Empty when the row is blocked. */
  eligibleUserIds: string[];
  /** Why nobody can answer this row, or null when somebody can. */
  blockedReason: string | null;
}

const AGENT_CANNOT_REMOVE_APPROVER =
  "Only a person can remove a required approver from a confirmed decision. An agent can name approvers, never remove them";

const ONLY_A_PERSON_APPROVES =
  "Only a person can approve a decision, signed in as themselves. Agents (including Zoe) cannot";

/**
 * Approve and decline are open only while a Decision is confirmed and
 * proposed. Before that nobody has been asked; after it the answers are
 * history.
 */
export function approvalsAreLive(decision: { reviewState: string; status: DecisionStatus }): boolean {
  return decision.reviewState === "CONFIRMED" && decision.status === "PROPOSED";
}

/** Approvers can be named, and matter to the gate, while a Decision is undecided. */
function isUndecided(status: DecisionStatus): boolean {
  return status === "OPEN" || status === "PROPOSED";
}

/**
 * Work out who may answer each row.
 *
 * - A named member answers their own row while they are still a member of
 *   the workspace.
 * - A Position's row is answered by any holder who is a person. Assistants
 *   and External agents hold Positions too, and never count.
 * - A row nobody can answer is blocked: the member left, the Position has no
 *   person as holder, or the user or Position was deleted (both ids null).
 */
export async function resolveApprovers(
  db: PrismaClient | Prisma.TransactionClient,
  workspaceId: string,
  rows: ApproverRow[],
): Promise<ResolvedApprover[]> {
  const userIds = rows.map((row) => row.userId).filter((id): id is string => id !== null);
  const members = await filterWorkspaceMembers(db as PrismaClient, workspaceId, userIds);
  return rows.map((row) => {
    if (row.userId) {
      const isMember = members.has(row.userId);
      return {
        ...row,
        kind: "user" as const,
        eligibleUserIds: isMember ? [row.userId] : [],
        blockedReason: isMember ? null : `${row.label} is no longer a member of this workspace`,
      };
    }
    if (row.positionId && row.position) {
      const people = row.position.holders
        .filter((holder) => !holder.workspaceUser.user.isAgent)
        .map((holder) => holder.workspaceUser.userId);
      return {
        ...row,
        kind: "position" as const,
        eligibleUserIds: people,
        blockedReason: people.length > 0 ? null : `${row.label} has no person as holder`,
      };
    }
    return {
      ...row,
      kind: "removed" as const,
      eligibleUserIds: [],
      blockedReason: `${row.label} is no longer in this workspace`,
    };
  });
}

export interface ApprovalSummary {
  /** Labels of approvers who can answer and have not approved. */
  waitingOn: string[];
  /** Labels of approvers nobody can answer for. They still count as not approved. */
  blocked: string[];
  /** Whether the viewer is one of the people who may answer. */
  canRespond: boolean;
}

/** Pure: what the rows say, for read models and the gate. */
export function approvalSummary(rows: ResolvedApprover[], viewerUserId: string | null): ApprovalSummary {
  const waitingOn: string[] = [];
  const blocked: string[] = [];
  for (const row of rows) {
    if (row.state === "APPROVED") continue;
    if (row.blockedReason) blocked.push(row.label);
    else waitingOn.push(row.label);
  }
  return {
    waitingOn,
    blocked,
    canRespond: viewerUserId !== null && rows.some((row) => row.eligibleUserIds.includes(viewerUserId)),
  };
}

/**
 * Send one approval notification (ADR-0090) once the response is on its way.
 * Recipients are re-checked against the Decision's visibility by the emit
 * pipeline, and a Decision that is not confirmed notifies nobody, so a caller
 * cannot leak a draft by emitting early.
 */
function notifyApproval(db: PrismaClient, actorUserId: string | null, subject: DecisionApprovalSubject): void {
  if (subject.recipientUserIds.length === 0) return;
  emitAfterResponse(
    "decision.approvalNotification",
    async () => (await loadEmitNotification())({
      db,
      actorUserId,
      category: NOTIFICATION_CATEGORIES.DECISION_APPROVAL,
      subject,
    }),
    { decisionId: subject.decisionId, kind: subject.kind },
  );
}

/**
 * The emit pipeline, loaded on first use. Its channels import the Prisma
 * singleton at module load, and this module is imported by code whose unit
 * tests run without one (the same reason the resolvers above are imported
 * directly rather than through the access barrel).
 */
let emitModule: Promise<{ emitNotification: EmitNotification }> | undefined;
async function loadEmitNotification() {
  // One shared load, so several notifications sent together wait on the
  // same import rather than racing their own.
  emitModule ??= import("~/server/services/notifications/emit/emitNotification");
  return (await emitModule).emitNotification;
}

/**
 * Tell the people behind each pending approver row that their approval is
 * needed: the named member, or every person holding the named Position.
 * `where` narrows it to the rows just added. Rows with no response window
 * are left out, since nobody has been asked on those yet.
 */
async function notifyRequested(
  db: PrismaClient,
  decision: { id: string; workspaceId: string },
  actorUserId: string,
  where: Prisma.DecisionApproverWhereInput = {},
): Promise<void> {
  const rows =
    (await db.decisionApprover.findMany({
      where: { ...where, decisionId: decision.id, state: "PENDING", requestedAt: { not: null } },
      select: approverRowSelect,
    })) ?? [];
  for (const row of await resolveApprovers(db, decision.workspaceId, rows)) {
    notifyApproval(db, actorUserId, {
      decisionId: decision.id,
      kind: "requested",
      approverId: row.id,
      approverLabel: row.label,
      recipientUserIds: row.eligibleUserIds,
      eventKey: String(row.requestedAt?.getTime() ?? 0),
    });
  }
}

/**
 * A Decision has just become confirmed and proposed: approvals are open.
 * Start the response window on every pending row and ask its approvers.
 * Called by every path that gets a Decision there (`setStatus`,
 * `confirmDraft`, a resolution draft, a person logging one). A Decision with
 * no pending approver costs one read and nothing else.
 */
export async function requestApprovals(
  db: PrismaClient,
  decision: { id: string; workspaceId: string },
  actorUserId: string,
): Promise<void> {
  const pending =
    (await db.decisionApprover.findMany({
      where: { decisionId: decision.id, state: "PENDING" },
      select: { id: true },
    })) ?? [];
  if (pending.length === 0) return;
  await db.decisionApprover.updateMany({
    where: { decisionId: decision.id, state: "PENDING" },
    data: { requestedAt: new Date(), remindedAt: null },
  });
  await notifyRequested(db, decision, actorUserId);
}

/**
 * Approvers named when a person logged a proposed Decision were given their
 * response window in the create itself. This only tells them.
 */
export async function announceNewApprovers(
  db: PrismaClient,
  decision: { id: string; workspaceId: string },
  actorUserId: string,
): Promise<void> {
  await notifyRequested(db, decision, actorUserId);
}

/**
 * Tell each approver whose answer a statement change cleared. `cleared` is
 * what {@link resetApprovals} returned. Skipped for a draft.
 */
export async function notifyApprovalsCleared(
  db: PrismaClient,
  decision: { id: string; workspaceId: string; reviewState: string },
  actorUserId: string,
  cleared: ApproverRow[],
): Promise<void> {
  if (decision.reviewState !== "CONFIRMED" || cleared.length === 0) return;
  const clearedAt = String(Date.now());
  for (const row of await resolveApprovers(db, decision.workspaceId, cleared)) {
    notifyApproval(db, actorUserId, {
      decisionId: decision.id,
      kind: "cleared",
      approverId: row.id,
      approverLabel: row.label,
      recipientUserIds: row.eligibleUserIds,
      eventKey: clearedAt,
    });
  }
}

/**
 * Who answers for a Decision when one of its approvals needs attention (a
 * decline, an approver who has not answered): its owner. Many Decisions have
 * no owner, so the fallback is the person who logged it, and when an agent
 * logged it, whoever named this approver.
 *
 * An agent can be both, and a notice addressed to an agent reaches nobody
 * (the pipeline drops agent recipients). So when the adder is an agent too,
 * the notice goes to the people among the Decision's deciders, and failing
 * that to the workspace's owners and admins. With none of those there is no
 * one to tell: that is reported, and the list is empty.
 */
async function approvalOwnerRecipients(
  db: PrismaClient,
  decision: {
    id: string;
    workspaceId: string;
    ownerId: string | null;
    createdById: string;
    createdBy?: { isAgent: boolean } | null;
  },
  row: { addedById: string },
  /** One per loop over approver rows: the Decision-level fallback is resolved once per Decision. */
  fallbacks: DecisionFallbackRecipients,
): Promise<string[]> {
  if (decision.ownerId) return [decision.ownerId];
  if (decision.createdBy?.isAgent === false) return [decision.createdById];

  const adder = await db.user.findFirst({ where: { id: row.addedById, isAgent: false }, select: { id: true } });
  if (adder) return [adder.id];

  let fallback = fallbacks.get(decision.id);
  if (!fallback) {
    fallback = decisionFallbackRecipients(db, decision);
    fallbacks.set(decision.id, fallback);
  }
  return fallback;
}

type DecisionFallbackRecipients = Map<string, Promise<string[]>>;

/** The part of {@link approvalOwnerRecipients} that depends only on the Decision. */
async function decisionFallbackRecipients(
  db: PrismaClient,
  decision: { id: string; workspaceId: string },
): Promise<string[]> {
  const deciders = await db.decisionDecider.findMany({
    where: { decisionId: decision.id, userId: { not: null }, user: { isAgent: false } },
    select: { userId: true },
  });
  const deciderIds = uniqueUserIds(deciders);
  if (deciderIds.length > 0) return deciderIds;

  const admins = await db.workspaceUser.findMany({
    where: { workspaceId: decision.workspaceId, role: { in: ["owner", "admin"] }, user: { isAgent: false } },
    select: { userId: true },
  });
  const adminIds = uniqueUserIds(admins);
  if (adminIds.length > 0) return adminIds;

  // Loaded here, not at the top: it pulls in the database client, which this
  // module's other importers do not need.
  const { reportHandledErrorServer } = await import("~/server/utils/reportHandledErrorServer");
  reportHandledErrorServer(new Error("No person to tell about a Decision approval that needs attention"), {
    area: "decisions.approvalOwnerRecipients",
    context: { decisionId: decision.id, workspaceId: decision.workspaceId },
  });
  return [];
}

function uniqueUserIds(rows: Array<{ userId: string | null }>): string[] {
  return Array.from(new Set(rows.flatMap((row) => (row.userId ? [row.userId] : []))));
}

/**
 * OD-3 (provisional): the response window is two working days for every
 * workspace. The requirement speaks of "the workspace's response window";
 * V1 ships this default only, with no per-workspace setting.
 */
export const APPROVAL_RESPONSE_WINDOW_WORKING_DAYS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows handled per cron tick. The cron runs every two minutes. */
const REMINDER_BATCH_SIZE = 200;

/**
 * The reminder, run from the `process-notifications` cron beside the
 * due-date reminders. For each approver row that is still pending once its
 * response window has passed, on a confirmed and proposed Decision: remind
 * the people who can answer it, tell the Decision's owner it is overdue, and
 * mark the row so the window is reminded once. A cleared approval starts a
 * new window (`requestedAt` moves, `remindedAt` is cleared), so it can be
 * reminded again. A blocked row has nobody to remind; its owner is still
 * told, because nothing else will move it.
 */
export async function generateApprovalReminders(
  db: PrismaClient,
  now: Date = new Date(),
): Promise<{ reminded: number }> {
  const rows = await db.decisionApprover.findMany({
    where: {
      state: "PENDING",
      remindedAt: null,
      // Working days are at least as long as calendar days, so this bound
      // never drops a row that is due; the exact check is below.
      requestedAt: { lte: new Date(now.getTime() - APPROVAL_RESPONSE_WINDOW_WORKING_DAYS * DAY_MS) },
      decision: { reviewState: "CONFIRMED", status: "PROPOSED" },
    },
    select: {
      ...approverRowSelect,
      decision: {
        select: {
          id: true,
          workspaceId: true,
          ownerId: true,
          createdById: true,
          createdBy: { select: { isAgent: true } },
        },
      },
    },
    orderBy: [{ requestedAt: "asc" }, { id: "asc" }],
    take: REMINDER_BATCH_SIZE,
  });
  const due = rows.filter(
    (row) =>
      row.requestedAt !== null &&
      addWorkingDays(row.requestedAt, APPROVAL_RESPONSE_WINDOW_WORKING_DAYS).getTime() <= now.getTime(),
  );
  if (due.length === 0) return { reminded: 0 };

  const emit = await loadEmitNotification();
  const decisionOf = new Map(due.map((row) => [row.id, row.decision]));
  const byWorkspace = new Map<string, typeof due>();
  for (const row of due) {
    byWorkspace.set(row.decision.workspaceId, [...(byWorkspace.get(row.decision.workspaceId) ?? []), row]);
  }

  let reminded = 0;
  const fallbacks: DecisionFallbackRecipients = new Map();
  for (const [workspaceId, workspaceRows] of byWorkspace) {
    for (const row of await resolveApprovers(db, workspaceId, workspaceRows)) {
      const decision = decisionOf.get(row.id);
      if (!decision || !row.requestedAt) continue;
      const subject = {
        decisionId: decision.id,
        approverId: row.id,
        approverLabel: row.label,
        eventKey: String(row.requestedAt.getTime()),
      };
      // Awaited, not deferred: a cron has no response to run after. The
      // dedupe key carries the window, so a tick that dies between the emit
      // and the stamp below cannot remind twice.
      if (row.eligibleUserIds.length > 0) {
        await emit({
          db,
          actorUserId: null,
          category: NOTIFICATION_CATEGORIES.DECISION_APPROVAL,
          subject: { ...subject, kind: "reminder", recipientUserIds: row.eligibleUserIds },
        });
      }
      const ownerRecipients = await approvalOwnerRecipients(db, decision, row, fallbacks);
      if (ownerRecipients.length > 0) {
        await emit({
          db,
          actorUserId: null,
          category: NOTIFICATION_CATEGORIES.DECISION_APPROVAL,
          subject: { ...subject, kind: "overdue", recipientUserIds: ownerRecipients },
        });
      }
      // Only this window: a row cleared and asked again meanwhile keeps its
      // new window un-reminded.
      await db.decisionApprover.updateMany({
        where: { id: row.id, remindedAt: null, requestedAt: row.requestedAt },
        data: { remindedAt: now },
      });
      reminded += 1;
    }
  }
  return { reminded };
}

/**
 * The one WHERE that defines "waiting on me": a confirmed, proposed Decision
 * with a pending approver row that is mine, by name or because I am a person
 * who holds the named Position. The Decision Log's filter, the Inbox tab and
 * its badge all use it, so they cannot disagree. It says nothing about
 * visibility: callers AND it with the resolver's access WHERE.
 *
 * Pending only. Once I have declined, the Decision is waiting on its owner
 * to change something, not on me.
 */
export function awaitingMyApprovalWhere(userId: string): Prisma.DecisionWhereInput {
  return {
    reviewState: "CONFIRMED",
    status: "PROPOSED",
    approvers: { some: myPendingApproverWhere(userId) },
  };
}

/**
 * A pending approver row that is this person's to answer: they are named, or
 * they are a person who holds the named Position. The row-level half of
 * {@link awaitingMyApprovalWhere}, for a read that wants to flag such rows.
 */
export function myPendingApproverWhere(userId: string): Prisma.DecisionApproverWhereInput {
  return {
    state: "PENDING",
    OR: [
      { userId },
      { position: { holders: { some: { workspaceUser: { userId, user: { isAgent: false } } } } } },
    ],
  };
}

/**
 * "Waiting on" for many Decisions at once, for list rows. Takes rows that
 * carry their un-approved approver rows and returns, per Decision id, who it
 * is waiting on, who is blocked, and whether it is waiting on the viewer.
 * Only a proposed Decision waits on anyone:
 * an open question has not asked yet and a decided one no longer does. A
 * list where no Decision has approvers costs no query.
 */
export async function summariseWaitingOn(
  db: PrismaClient,
  decisions: Array<{ id: string; workspaceId: string; status: DecisionStatus; approvers?: ApproverRow[] }>,
  /** When given, each summary also says whether it is waiting on this person. */
  viewerUserId: string | null = null,
): Promise<Map<string, { waitingOn: string[]; blocked: string[]; waitingOnViewer: boolean }>> {
  const byWorkspace = new Map<string, ApproverRow[]>();
  for (const decision of decisions) {
    if (decision.status !== "PROPOSED" || !decision.approvers?.length) continue;
    const rows = byWorkspace.get(decision.workspaceId) ?? [];
    rows.push(...decision.approvers);
    byWorkspace.set(decision.workspaceId, rows);
  }
  const summaries = new Map<string, { waitingOn: string[]; blocked: string[]; waitingOnViewer: boolean }>();
  for (const [workspaceId, rows] of byWorkspace) {
    for (const row of await resolveApprovers(db, workspaceId, rows)) {
      if (row.state === "APPROVED") continue;
      const summary = summaries.get(row.decisionId) ?? { waitingOn: [], blocked: [], waitingOnViewer: false };
      (row.blockedReason ? summary.blocked : summary.waitingOn).push(row.label);
      // The same rule as `awaitingMyApprovalWhere`, read off rows already
      // loaded: a pending row the viewer may answer.
      if (viewerUserId !== null && row.state === "PENDING" && row.eligibleUserIds.includes(viewerUserId)) {
        summary.waitingOnViewer = true;
      }
      summaries.set(row.decisionId, summary);
    }
  }
  return summaries;
}

/** "Ana", "Ana and Ben", "Ana, Ben and Cy". */
export function formatNameList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The gate. Every path that moves a Decision to ACCEPTED calls this first:
 * the status menu (`setStatus`), confirm-as-accepted (`confirmDraft`) and a
 * resolution draft (`applyDraftResolution`). It refuses, naming who the
 * Decision is waiting on, while any required approver has not approved. A
 * blocked row counts as not approved. A Decision with no approver rows passes
 * after one read, which is the "behaves as before" rule.
 */
export async function assertApprovalsComplete(
  db: PrismaClient | Prisma.TransactionClient,
  decisionId: string,
): Promise<void> {
  const rows =
    (await db.decisionApprover.findMany({
      where: { decisionId, state: { not: "APPROVED" } },
      select: {
        ...approverRowSelect,
        decision: { select: { workspaceId: true, status: true, reviewState: true } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })) ?? [];
  const decision = rows[0]?.decision;
  if (!decision) return;
  const resolved = await resolveApprovers(db, decision.workspaceId, rows);
  const parts = [`Waiting on ${formatNameList(resolved.map((row) => row.label))}`];
  for (const row of resolved) {
    if (row.blockedReason) parts.push(row.blockedReason);
  }
  // Nobody can approve until approvals are open, so say how to open them.
  if (decision.reviewState !== "CONFIRMED") {
    parts.push("Confirm it as proposed so they can approve");
  } else if (decision.status !== "PROPOSED") {
    parts.push("Mark it proposed so they can approve");
  }
  throw new TRPCError({ code: "BAD_REQUEST", message: parts.join(". ") });
}

/**
 * The gate again, inside the transaction that writes ACCEPTED and under the
 * Decision's row lock. The first check runs before the write so a refusal is
 * cheap; this one closes the gap between that read and the write, where an
 * approver could be named or an approval cleared by a statement edit. Both of
 * those take the same lock, so they finish before this read or wait for the
 * accept to commit.
 */
export async function assertApprovalsCompleteLocked(
  tx: Prisma.TransactionClient,
  decisionId: string,
): Promise<void> {
  await lockDecisionForApprovals(tx, decisionId);
  await assertApprovalsComplete(tx, decisionId);
}

/** Why approvals were cleared. */
export type ApprovalResetReason = "statement_changed" | "reopened";

/**
 * Whether saving `nextStatement` must clear the Decision's approvals: it has
 * approvers, and the statement really differs once trimmed. People approved
 * the statement they read, so a different one needs approving again. One
 * small read, and none of the rest of the reset, for a Decision with no
 * approvers. Title, body, scope, owner and date edits never clear anything.
 */
export async function statementChangeClearsApprovals(
  db: PrismaClient,
  decisionId: string,
  nextStatement: string,
): Promise<boolean> {
  const row = await db.decisionApprover.findFirst({
    where: { decisionId },
    select: { decision: { select: { statement: true } } },
  });
  return !!row && row.decision.statement.trim() !== nextStatement.trim();
}

/** Whether the Decision has any required approver, answered or not. */
export async function hasApprovers(db: PrismaClient, decisionId: string): Promise<boolean> {
  return (await db.decisionApprover.count({ where: { decisionId } })) > 0;
}

/**
 * Put every approver row back to PENDING with its answer cleared. Called in
 * the caller's transaction, after the write that made the answers stale (the
 * new statement, the status move), so the response window is restarted only
 * when approvals are open in the Decision's new state. Returns the rows whose
 * answer was cleared, for the caller to tell those approvers.
 */
export async function resetApprovals(
  db: PrismaClient | Prisma.TransactionClient,
  decisionId: string,
  reason: ApprovalResetReason,
) {
  const rows =
    (await db.decisionApprover.findMany({
      where: { decisionId },
      select: {
        ...approverRowSelect,
        decision: { select: { workspaceId: true, status: true, reviewState: true } },
      },
    })) ?? [];
  const decision = rows[0]?.decision;
  if (!decision) return { reason, reset: 0, cleared: [], requestedAt: null };
  const requestedAt = approvalsAreLive(decision) ? new Date() : null;
  await db.decisionApprover.updateMany({
    where: { decisionId },
    data: {
      state: "PENDING",
      respondedById: null,
      respondedAt: null,
      comment: null,
      requestedAt,
      remindedAt: null,
    },
  });
  return { reason, reset: rows.length, cleared: rows.filter((row) => row.state !== "PENDING"), requestedAt };
}

export interface ApprovalView {
  approvers: Array<{
    id: string;
    kind: ResolvedApprover["kind"];
    /** The named member, or null for a Position or a removed approver. */
    userId: string | null;
    positionId: string | null;
    label: string;
    state: DecisionApprovalState;
    respondedByName: string | null;
    respondedAt: Date | null;
    comment: string | null;
    blockedReason: string | null;
    /** The viewer is one of the people who may answer this row. */
    isMine: boolean;
  }>;
  waitingOn: string[];
  blocked: string[];
  /** The viewer may approve or decline right now. */
  canRespond: boolean;
  /** Approvals are open: the Decision is confirmed and proposed. */
  approvalsLive: boolean;
}

const NO_APPROVERS: ApprovalView = {
  approvers: [],
  waitingOn: [],
  blocked: [],
  canRespond: false,
  approvalsLive: false,
};

/**
 * The approvals part of a Decision's detail read: each approver with its
 * state, who the Decision is waiting on, and whether the viewer may answer.
 * A Decision with no approvers costs one query and returns the empty view.
 */
export async function loadApprovalView(
  db: PrismaClient,
  decision: { id: string; workspaceId: string; status: DecisionStatus; reviewState: string },
  viewerUserId: string,
): Promise<ApprovalView> {
  const rows =
    (await db.decisionApprover.findMany({
      where: { decisionId: decision.id },
      select: approverRowSelect,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })) ?? [];
  if (rows.length === 0) return NO_APPROVERS;
  const resolved = await resolveApprovers(db, decision.workspaceId, rows);
  const summary = approvalSummary(resolved, viewerUserId);
  const live = approvalsAreLive(decision);
  const undecided = isUndecided(decision.status);
  return {
    approvers: resolved.map((row) => ({
      id: row.id,
      kind: row.kind,
      userId: row.userId,
      positionId: row.positionId,
      label: row.label,
      state: row.state,
      respondedByName: row.respondedBy?.name ?? null,
      respondedAt: row.respondedAt,
      comment: row.comment,
      blockedReason: row.blockedReason,
      isMine: row.eligibleUserIds.includes(viewerUserId),
    })),
    // Once a Decision is decided its approvers are history, not a queue.
    waitingOn: undecided ? summary.waitingOn : [],
    blocked: undecided ? summary.blocked : [],
    canRespond: live && summary.canRespond,
    approvalsLive: live,
  };
}

/** What the removal rule may look at about the person removing an approver. */
export interface ApproverRemovalActor {
  /** They have edit access to the Decision (`canEditDecision`). */
  canEdit: boolean;
  /** They are the Decision's accountable owner. */
  isOwner: boolean;
  /** Their role in the workspace; null when they are not a member. */
  workspaceRole: WorkspaceRole | null;
}

/**
 * OD-1: who may remove a required approver. Decided by James on 2026-12-07:
 * a workspace admin (or the workspace owner), and nobody else.
 *
 * Edit access alone is not enough, and neither is being the Decision's
 * owner: otherwise whoever must get the approval could remove the approver
 * and accept the Decision themselves. An admin is the way past an approver
 * who is away or has left. Every removal is written to the activity feed and
 * the removed approver is told.
 *
 * This is the whole rule for people. Agents are refused before it is asked
 * (`setApprovers`): an agent may never remove an approver from a confirmed
 * Decision, whatever this returns.
 */
export function canRemoveApprover(actor: ApproverRemovalActor): boolean {
  if (!actor.canEdit) return false;
  return actor.workspaceRole === "owner" || actor.workspaceRole === "admin";
}

/** What `setApprovers` reads before it decides anything. */
const approverEditSelect = {
  id: true,
  workspaceId: true,
  number: true,
  title: true,
  statement: true,
  status: true,
  reviewState: true,
  ownerId: true,
  // The resolver's subject columns, to check a named member can see it.
  projectId: true,
  transcriptionSession: { select: { id: true, userId: true, projectId: true, workspaceId: true, isInviteOnly: true } },
  approvers: { select: approverRowSelect },
} satisfies Prisma.DecisionSelect;

export interface ApproverToCreate {
  userId: string | null;
  positionId: string | null;
  label: string;
}

/** What naming an approver needs to know about the Decision. */
export interface ApproverTarget extends Omit<DecisionAccessSubject, "reviewState"> {
  /** Rows already on the Decision, so naming someone twice is a no-op. */
  approvers: Array<{ userId: string | null; positionId: string | null }>;
}

/**
 * Check who is to be named and snapshot their labels.
 *
 * - A member must belong to the workspace and be a person: an agent account
 *   cannot approve, so naming one would block the Decision for good.
 * - A member must be able to see the Decision. A meeting-linked Decision is
 *   visible only through its meeting (ADR-0060) and a restricted project
 *   narrows who can read its Decisions, so a workspace member is not always
 *   someone who can open it. Checked as a confirmed Decision, which is how
 *   the approver will meet it: a draft is visible only to its editors.
 * - A Position must belong to the workspace. Whether it has a holder is not
 *   checked here; an empty Position shows as blocked until someone holds it.
 *   When people do hold it, at least one of them must be able to see the
 *   Decision, for the same reason as a named member.
 */
export async function prepareApprovers(
  db: PrismaClient,
  decision: ApproverTarget,
  refs: ApproverRef[],
): Promise<ApproverToCreate[]> {
  const namedUsers = new Set(decision.approvers.map((row) => row.userId));
  const namedPositions = new Set(decision.approvers.map((row) => row.positionId));
  const userIds = [
    ...new Set(refs.map((ref) => ref.userId).filter((id): id is string => typeof id === "string")),
  ].filter((id) => !namedUsers.has(id));
  const positionIds = [
    ...new Set(refs.map((ref) => ref.positionId).filter((id): id is string => typeof id === "string")),
  ].filter((id) => !namedPositions.has(id));
  const prepared: ApproverToCreate[] = [];

  if (userIds.length > 0) {
    const [users, members] = await Promise.all([
      db.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, name: true, email: true, isAgent: true },
      }),
      filterWorkspaceMembers(db, decision.workspaceId, userIds),
    ]);
    const byId = new Map(users.map((user) => [user.id, user]));
    for (const userId of userIds) {
      const user = byId.get(userId);
      if (!user || !members.has(userId)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Approver not found in this workspace" });
      }
      const label = user.name ?? user.email ?? "Unknown";
      if (user.isAgent) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${label} is an agent. A required approver is a person or a Position`,
        });
      }
      const access = await getDecisionAccess(db, userId, { ...decision, reviewState: "CONFIRMED" });
      if (!canViewDecision(access)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${label} cannot see this decision, so they cannot approve it`,
        });
      }
      prepared.push({ userId, positionId: null, label });
    }
  }

  if (positionIds.length > 0) {
    const positions = await db.position.findMany({
      where: { id: { in: positionIds }, workspaceId: decision.workspaceId },
      select: {
        id: true,
        title: true,
        holders: { select: { workspaceUser: { select: { userId: true, user: { select: { isAgent: true } } } } } },
      },
    });
    const byId = new Map(positions.map((position) => [position.id, position]));
    for (const positionId of positionIds) {
      const position = byId.get(positionId);
      if (!position) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Position not found in this workspace" });
      }
      // Same rule as a named member: someone must be able to open it. A
      // Position with people who hold it, none of whom can see the Decision,
      // would show as waiting with nobody able to answer.
      const people = (position.holders ?? [])
        .filter((holder) => !holder.workspaceUser.user.isAgent)
        .map((holder) => holder.workspaceUser.userId);
      if (people.length > 0) {
        const views = await Promise.all(
          people.map(async (userId) =>
            canViewDecision(await getDecisionAccess(db, userId, { ...decision, reviewState: "CONFIRMED" })),
          ),
        );
        if (!views.some(Boolean)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Nobody who holds ${position.title} can see this decision, so it cannot be approved`,
          });
        }
      }
      prepared.push({ userId: null, positionId, label: position.title });
    }
  }
  return prepared;
}

/**
 * Take the Decision's row lock for the rest of the transaction, so writes to
 * its approvals happen one at a time. Every transaction that changes approval
 * state locks the Decision first: answering, editing the approver list, and
 * (through their own `decision.update`, which takes the same lock) a
 * statement change and a re-open. Two things depend on it:
 *
 * - Two approvers giving the last two approvals at once. Without the lock
 *   each transaction counts the other's uncommitted row as un-approved, and
 *   neither accepts the Decision.
 * - One lock order everywhere, so an approval and a statement edit that
 *   cross cannot deadlock.
 */
async function lockDecisionForApprovals(tx: Prisma.TransactionClient, decisionId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "Decision" WHERE "id" = ${decisionId} FOR UPDATE`;
}

const CHANGED_WHILE_ANSWERING = new TRPCError({
  code: "CONFLICT",
  message: "This decision changed while you were answering. Reload and try again",
});

export interface SetApproversInput {
  decisionId: string;
  workspaceId: string;
  /** The acting user. */
  userId: string;
  /** Who is acting, from the verified credential (`resolvePrincipal`). */
  principal: Principal;
  add?: ApproverRef[];
  /** Ids of `DecisionApprover` rows to remove. */
  remove?: string[];
}

/**
 * Name or remove required approvers.
 *
 * - Only while the Decision is OPEN or PROPOSED. Once it is decided, its
 *   approvers are part of the record.
 * - A person removes under {@link canRemoveApprover} (OD-1).
 * - An agent may name an approver at any time, which only tightens the
 *   Decision, and may remove one only before the Decision is confirmed
 *   (record integrity, ADR-0071).
 * - Naming someone who is already an approver is a no-op, so the call is
 *   safe to repeat. A new approver on a Decision whose approvals are already
 *   open is asked at once: their response window starts now.
 * - Removing an approver never accepts the Decision, even when it was the
 *   last one who had not approved. A person accepts by hand.
 * - Each add and each removal is written to the activity feed, unless the
 *   Decision is still a draft (the feed has no per-entity access check).
 */
export async function setApprovers(db: PrismaClient, input: SetApproversInput) {
  const decision = await db.decision.findFirst({
    where: { id: input.decisionId, workspaceId: input.workspaceId },
    select: approverEditSelect,
  });
  if (!decision) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Decision not found" });
  }

  if (!isUndecided(decision.status)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This decision is already decided, so its approvers are part of the record. Re-open it to change them",
    });
  }

  const removeIds = new Set(input.remove ?? []);
  const toRemove = decision.approvers.filter((row) => removeIds.has(row.id));
  if (toRemove.length > 0) {
    if (isAgentActing(input.principal)) {
      if (decision.reviewState === "CONFIRMED") {
        throw new TRPCError({ code: "FORBIDDEN", message: AGENT_CANNOT_REMOVE_APPROVER });
      }
    } else {
      const access = await getDecisionAccess(db, input.userId, decision);
      const allowed = canRemoveApprover({
        canEdit: canEditDecision(access),
        isOwner: decision.ownerId === input.userId,
        workspaceRole: access.workspaceRole,
      });
      if (!allowed) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You cannot remove a required approver from this decision" });
      }
    }
  }
  const toAdd = await prepareApprovers(db, decision, input.add ?? []);
  if (toAdd.length === 0 && toRemove.length === 0) return { added: 0, removed: 0 };

  const confirmed = decision.reviewState === "CONFIRMED";
  // Who to tell about a removal has to be worked out while the rows exist.
  const removed = confirmed && toRemove.length > 0 ? await resolveApprovers(db, decision.workspaceId, toRemove) : [];
  const requestedAt = await db.$transaction(async (tx) => {
    await lockDecisionForApprovals(tx, decision.id);
    // The last approval may have accepted it since the read above. A decided
    // Decision's approvers are part of the record.
    const current = await tx.decision.findFirst({
      where: { id: decision.id, workspaceId: decision.workspaceId },
      select: { status: true, reviewState: true },
    });
    if (!current || !isUndecided(current.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This decision was decided while you were editing its approvers. Reload and try again",
      });
    }
    // Whether approvals are open is read here, under the lock, not from the
    // read above: the Decision may have become proposed (or been confirmed)
    // in between, and a row added without a response window is never asked
    // or reminded, yet still gates acceptance.
    const requestedAt = approvalsAreLive(current) ? new Date() : null;
    if (toRemove.length > 0) {
      await tx.decisionApprover.deleteMany({
        where: { decisionId: decision.id, id: { in: toRemove.map((row) => row.id) } },
      });
    }
    if (toAdd.length > 0) {
      await tx.decisionApprover.createMany({
        data: toAdd.map((approver) => ({
          decisionId: decision.id,
          userId: approver.userId,
          positionId: approver.positionId,
          label: approver.label,
          requestedAt,
          addedById: input.userId,
        })),
        // Two people naming the same approver at once: the unique index
        // keeps one row and neither call fails.
        skipDuplicates: true,
      });
    }
    return requestedAt;
  });

  // A new approver on a decision whose approvals are open is asked at once.
  if (requestedAt && toAdd.length > 0) {
    await notifyRequested(db, decision, input.userId, {
      OR: [
        { userId: { in: toAdd.map((a) => a.userId).filter((id): id is string => id !== null) } },
        { positionId: { in: toAdd.map((a) => a.positionId).filter((id): id is string => id !== null) } },
      ],
    });
  }
  // A removed approver is told (OD-1): removal is the only way past them.
  const removedAt = String(Date.now());
  for (const row of removed) {
    notifyApproval(db, input.userId, {
      decisionId: decision.id,
      kind: "removed",
      approverId: row.id,
      approverLabel: row.label,
      recipientUserIds: row.eligibleUserIds,
      eventKey: removedAt,
    });
  }

  if (confirmed) {
    const base = {
      workspaceId: decision.workspaceId,
      userId: input.userId,
      entityType: "decision" as const,
      entityId: decision.id,
    };
    const metadata = { title: activityTitle(decision), label: formatDecisionLabel(decision.number) };
    if (toAdd.length > 0) {
      await recordActivity(db, {
        ...base,
        action: "approver_added",
        metadata: { ...metadata, approvers: toAdd.map((approver) => approver.label) },
      });
    }
    if (toRemove.length > 0) {
      await recordActivity(db, {
        ...base,
        action: "approver_removed",
        metadata: { ...metadata, approvers: toRemove.map((row) => row.label) },
      });
    }
  }
  return { added: toAdd.length, removed: toRemove.length };
}

/**
 * An approver who approves stands behind the decision, so they become one of
 * its deciders. Skipped when they already are one (same account or same
 * email). Agent accounts named as deciders before a person stood behind the
 * decision are replaced, the rule `claimDeciderWrite` applies on acceptance.
 */
async function seatApproverAsDecider(tx: Prisma.TransactionClient, decisionId: string, userId: string) {
  const [person, deciders] = await Promise.all([
    tx.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, isAgent: true },
    }),
    tx.decisionDecider.findMany({
      where: { decisionId },
      select: { id: true, userId: true, email: true, user: { select: { isAgent: true } } },
    }),
  ]);
  if (!person || person.isAgent) return;
  const agentDeciderIds = deciders.filter((decider) => decider.user?.isAgent === true).map((decider) => decider.id);
  if (agentDeciderIds.length > 0) {
    await tx.decisionDecider.deleteMany({ where: { id: { in: agentDeciderIds } } });
  }
  const email = person.email?.trim().toLowerCase() ?? null;
  const alreadySeated = deciders.some(
    (decider) =>
      decider.user?.isAgent !== true &&
      (decider.userId === person.id || (email !== null && decider.email?.toLowerCase() === email)),
  );
  if (alreadySeated) return;
  await tx.decisionDecider.create({
    data: { decisionId, userId: person.id, name: person.name ?? person.email ?? "Unknown", email },
  });
}

export interface RespondToApprovalInput {
  decisionId: string;
  workspaceId: string;
  /** The person answering. */
  userId: string;
  /** Who is acting, from the verified credential. Only a person answers. */
  principal: Principal;
  response: ApprovalResponse;
  /** Why, in the person's words. Required to decline. */
  comment?: string | null;
}

/**
 * Record one person's answer on every approver row that is theirs to answer.
 * Approving seats them as a decider, and when no row is left un-approved the
 * Decision is accepted in the same transaction, with the same activity entry
 * and outbound post the status menu would produce. Declining needs a comment,
 * leaves the Decision proposed and takes the person out of its deciders. An
 * answer can be changed for as long as the Decision is still proposed.
 */
export async function respondToApproval(db: PrismaClient, input: RespondToApprovalInput) {
  // The router is `humanOnlyProcedure` too; the service holds the rule so no
  // other caller can approve as an agent (ADR-0070, ADR-0071).
  if (isAgentActing(input.principal)) {
    throw new TRPCError({ code: "FORBIDDEN", message: ONLY_A_PERSON_APPROVES });
  }
  const decision = await db.decision.findFirst({
    where: { id: input.decisionId, workspaceId: input.workspaceId },
    select: {
      id: true,
      workspaceId: true,
      number: true,
      title: true,
      statement: true,
      status: true,
      reviewState: true,
      decidedAt: true,
      // Who hears about a decline: the owner, else the person who logged it.
      ownerId: true,
      createdById: true,
      createdBy: { select: { isAgent: true } },
      approvers: { select: approverRowSelect, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });
  if (!decision) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Decision not found" });
  }
  if (!approvalsAreLive(decision)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        decision.reviewState !== "CONFIRMED"
          ? "This decision is still a draft. It can be approved once a person confirms it"
          : "A decision can be approved or declined only while it is proposed",
    });
  }
  const rows = await resolveApprovers(db, decision.workspaceId, decision.approvers);
  const mine = rows.filter((row) => row.eligibleUserIds.includes(input.userId));
  if (mine.length === 0) {
    throw new TRPCError({ code: "FORBIDDEN", message: "You are not a required approver of this decision" });
  }

  const approving = input.response === "APPROVE";
  const state: DecisionApprovalState = approving ? "APPROVED" : "DECLINED";
  const comment = approving ? null : (input.comment?.trim() ?? "");
  if (!approving && !comment) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Say why you are declining, so the owner knows what to change" });
  }
  // Answering again with the same answer changes nothing and accepts nothing.
  const changing = mine.filter((row) => row.state !== state || (row.comment ?? null) !== comment);
  if (changing.length === 0) return { decisionId: decision.id, state, accepted: false };

  const now = new Date();
  const accepted = await db.$transaction(async (tx) => {
    await lockDecisionForApprovals(tx, decision.id);
    // Approvals may have closed since the read above (accepted by the other
    // approver, re-opened as a question, deprecated).
    const current = await tx.decision.findFirst({
      where: { id: decision.id, workspaceId: decision.workspaceId },
      select: { status: true, reviewState: true },
    });
    if (!current || !approvalsAreLive(current)) throw CHANGED_WHILE_ANSWERING;
    for (const row of changing) {
      // Compare-and-set from what was read: the state, and the response
      // window. A statement edit restarts the window on every row, so an
      // answer given to the old statement misses instead of landing on the
      // new one. A row answered or cleared meanwhile misses the same way.
      const { count } = await tx.decisionApprover.updateMany({
        where: { id: row.id, state: row.state, requestedAt: row.requestedAt },
        data: { state, respondedById: input.userId, respondedAt: now, comment },
      });
      if (count === 0) throw CHANGED_WHILE_ANSWERING;
    }
    if (!approving) {
      // Someone who declines does not stand behind the decision, whether an
      // earlier approval seated them or they were named when it was logged.
      await tx.decisionDecider.deleteMany({ where: { decisionId: decision.id, userId: input.userId } });
      return false;
    }
    await seatApproverAsDecider(tx, decision.id, input.userId);
    const unapproved = await tx.decisionApprover.count({
      where: { decisionId: decision.id, state: { not: "APPROVED" } },
    });
    if (unapproved > 0) return false;
    // The last approval accepts, but only a decision that is still proposed.
    const moved = await tx.decision.updateMany({
      where: { id: decision.id, workspaceId: decision.workspaceId, reviewState: "CONFIRMED", status: "PROPOSED" },
      data: { status: "ACCEPTED", ...(decision.decidedAt ? {} : { decidedAt: now }) },
    });
    return moved.count === 1;
  });

  // Approvals are open only on a confirmed decision, so this never reaches
  // the feed for a draft.
  await recordActivity(db, {
    workspaceId: decision.workspaceId,
    userId: input.userId,
    entityType: "decision",
    entityId: decision.id,
    action: approving ? "approved" : "declined",
    metadata: {
      title: activityTitle(decision),
      label: formatDecisionLabel(decision.number),
      approvers: changing.map((row) => row.label),
    },
  });
  if (!approving) {
    // The owner has to change something, so the owner is told. With no
    // owner: whoever logged it when that was a person, else whoever named
    // this approver, else the deciders, else the workspace's admins.
    const fallbacks: DecisionFallbackRecipients = new Map();
    for (const row of changing) {
      const recipientUserIds = await approvalOwnerRecipients(db, decision, row, fallbacks);
      if (recipientUserIds.length === 0) continue;
      notifyApproval(db, input.userId, {
        decisionId: decision.id,
        kind: "declined",
        approverId: row.id,
        approverLabel: row.label,
        recipientUserIds,
        eventKey: String(now.getTime()),
        comment: comment ?? undefined,
      });
    }
  }
  if (accepted) {
    await recordDecisionStatusChange(db, {
      decision: { ...decision, status: "ACCEPTED" },
      from: "PROPOSED",
      userId: input.userId,
      actorIsAgent: false,
      metadata: { acceptedByApproval: true },
    });
  }
  return { decisionId: decision.id, state, accepted };
}
