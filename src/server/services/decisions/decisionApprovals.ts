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
import { filterWorkspaceMembers } from "~/server/services/access/resolvers/workspaceResolver";
import { isAgentActing, recordDecisionStatusChange } from "~/server/services/decisions/decisionLifecycle";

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
  respondedBy: { select: { id: true, name: true } },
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
 * Work out who may answer each row. A named member answers their own row
 * while they are still a member of the workspace; a row whose user was
 * deleted (both ids null) or has left is blocked.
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

/** What `setApprovers` reads before it decides anything. */
const approverEditSelect = {
  id: true,
  workspaceId: true,
  status: true,
  reviewState: true,
  approvers: { select: { id: true, userId: true, positionId: true, label: true } },
} satisfies Prisma.DecisionSelect;

type ApproverEditSubject = Prisma.DecisionGetPayload<{ select: typeof approverEditSelect }>;

interface ApproverToCreate {
  userId: string | null;
  positionId: string | null;
  label: string;
}

/**
 * Check the people to be named and snapshot their labels. A named approver
 * must be a member of the workspace and a person: an agent account cannot
 * approve, so naming one would block the Decision for good.
 */
async function prepareApprovers(
  db: PrismaClient,
  decision: ApproverEditSubject,
  refs: ApproverRef[],
): Promise<ApproverToCreate[]> {
  const already = new Set(decision.approvers.map((row) => row.userId).filter((id): id is string => id !== null));
  const userIds = [
    ...new Set(refs.map((ref) => ref.userId).filter((id): id is string => typeof id === "string")),
  ].filter((id) => !already.has(id));
  if (userIds.length === 0) return [];

  const [users, members] = await Promise.all([
    db.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true, isAgent: true },
    }),
    filterWorkspaceMembers(db, decision.workspaceId, userIds),
  ]);
  const byId = new Map(users.map((user) => [user.id, user]));
  return userIds.map((userId) => {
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
    return { userId, positionId: null, label };
  });
}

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
 * Name or remove required approvers. Naming someone who is already an
 * approver is a no-op, so the call is safe to repeat. A new approver on a
 * Decision whose approvals are already open is asked at once: their response
 * window starts now.
 */
export async function setApprovers(db: PrismaClient, input: SetApproversInput) {
  const decision = await db.decision.findFirst({
    where: { id: input.decisionId, workspaceId: input.workspaceId },
    select: approverEditSelect,
  });
  if (!decision) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Decision not found" });
  }

  const removeIds = new Set(input.remove ?? []);
  const toRemove = decision.approvers.filter((row) => removeIds.has(row.id));
  const toAdd = await prepareApprovers(db, decision, input.add ?? []);
  if (toAdd.length === 0 && toRemove.length === 0) return { added: 0, removed: 0 };

  const requestedAt = approvalsAreLive(decision) ? new Date() : null;
  await db.$transaction(async (tx) => {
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
  });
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
    for (const row of changing) {
      // Compare-and-set from the state that was read: a row cleared or
      // answered meanwhile is a miss, never a silent overwrite.
      const { count } = await tx.decisionApprover.updateMany({
        where: { id: row.id, state: row.state },
        data: { state, respondedById: input.userId, respondedAt: now, comment },
      });
      if (count === 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This approval changed while you were answering. Reload and try again",
        });
      }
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
