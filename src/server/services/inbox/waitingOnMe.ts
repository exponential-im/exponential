import type { Prisma, PrismaClient } from "@prisma/client";
import { loadOpenQuestions, WAITING_QUESTION_STATUSES } from "~/server/services/projectDriver/questions";
import {
  buildDecisionAccessWhereAcrossWorkspaces,
  buildProjectAccessWhere,
  buildWorkspaceAccessWhere,
  canEditDecision,
  getDecisionAccess,
} from "~/server/services/access";
import { myOverdueActionsWhere } from "~/server/services/actions/myActionsWhere";
import { buildActionAccessWhere } from "~/server/services/access";
import { compareOverdue } from "~/lib/actions/partition";
import { formatDecisionLabel } from "~/lib/decision-label";
import {
  awaitingMyApprovalWhere,
  myPendingApproverWhere,
} from "~/server/services/decisions/decisionApprovals";
import { actionInWorkspaceWhere, scopeTo } from "./workspaceScope";

/**
 * The inbox's "Waiting on me" tab: everything across the user's workspaces
 * that is blocked on them to act. Five kinds, each with its own WHERE
 * builder so the list and the sidebar badge count the same set:
 *
 * - **Decisions** still OPEN or PROPOSED that the user owns or is a decider
 *   on, and proposed Decisions waiting on their approval as a required
 *   approver, by name or through a Position they hold (ADR-0090). Confirmed
 *   only, through the decision resolver.
 * - **Draft decisions to review** — meetings the user owns with AI-extracted
 *   drafts awaiting confirm/reject (the same person the "draft decisions to
 *   review" notification goes to), and meeting-less drafts an agent logged
 *   for them: by their own Assistant / External agent, or by Zoe acting as
 *   them (`source: AGENT`).
 * - **QA tickets** that are theirs to promote — the `yourWork.waitingOnYou`
 *   rule, widened to every workspace they belong to.
 * - **Overdue actions** — the `/today` overdue bucket (ADR-0034).
 */

/** Rows per kind the tab renders; counts are always the full totals. */
export const WAITING_ROW_CAP = 20;

/**
 * How many overdue rows are loaded to pick the tab's first rows from. The
 * priority order can't be expressed in SQL, so it's applied in memory to
 * the oldest rows; a backlog bigger than this still counts in full.
 */
export const OVERDUE_WINDOW = 500;

/** Decision statuses that still need someone to decide. */
const UNDECIDED_STATUSES = ["OPEN", "PROPOSED"] as const;

export function decisionsAwaitingMeWhere(
  userId: string,
): Prisma.DecisionWhereInput {
  return {
    AND: [
      buildDecisionAccessWhereAcrossWorkspaces(userId),
      {
        OR: [
          {
            status: { in: [...UNDECIDED_STATUSES] },
            OR: [
              { ownerId: userId },
              {
                deciders: { some: { userId } },
                // Approving seats the approver as a decider. That seat alone
                // does not put the decision back on their list: they have
                // done their part and it is waiting on the other approvers.
                NOT: { approvers: { some: { state: "APPROVED", respondedById: userId } } },
              },
            ],
          },
          // A required approval that is mine to give. The same WHERE as the
          // Decision Log's "Waiting on me" filter, so the two cannot disagree.
          awaitingMyApprovalWhere(userId),
        ],
      },
    ],
  };
}

/**
 * Meetings the user owns that carry draft decisions awaiting review.
 * Archived meetings are out, as on every other meeting surface — archiving
 * is how a user says "done with this", so its drafts must not pin the badge.
 */
export function meetingsWithDraftsToReviewWhere(
  userId: string,
): Prisma.TranscriptionSessionWhereInput {
  return {
    userId,
    archivedAt: null,
    decisions: { some: { reviewState: "DRAFT" } },
  };
}

/**
 * Meeting-less draft decisions an agent logged that are the user's to
 * confirm or reject: authored by an agent they own, or by Zoe acting as them.
 * Meeting drafts are reviewed per meeting (above), so they are left out here.
 * Scoped to what the user can still reach — workspace membership, and the
 * project when there is one.
 */
export function agentDraftsToReviewWhere(
  userId: string,
): Prisma.DecisionWhereInput {
  return {
    AND: [
      { reviewState: "DRAFT", transcriptionSessionId: null },
      {
        OR: [
          { createdById: userId },
          { createdBy: { externalAgentShadow: { ownerId: userId } } },
        ],
      },
      { workspace: buildWorkspaceAccessWhere(userId) },
      { OR: [{ projectId: null }, { project: buildProjectAccessWhere(userId) }] },
    ],
  };
}

/**
 * The drafts in one workspace that came from an unarchived meeting the user
 * owns. Decisions, not meetings: the Decision Log's line counts drafts.
 */
export function meetingDraftDecisionsToReviewWhere(
  userId: string,
  workspaceId: string,
): Prisma.DecisionWhereInput {
  return {
    workspaceId,
    reviewState: "DRAFT",
    transcriptionSession: { userId, archivedAt: null },
  };
}

/**
 * How many draft decisions in one workspace the user can confirm or reject
 * now: the drafts of their meetings, plus the agent drafts above that they
 * may still edit. Backs the Decision Log's "drafts waiting for your review"
 * line, the only sign of a draft on that page: the log itself never lists or
 * counts one (ADR-0070).
 *
 * An agent draft is only readable through `agentDraftsToReviewWhere`. Confirm
 * needs edit access, so each project scope is resolved once, as the Inbox
 * does for its Confirm buttons: a person demoted to viewer is not told that
 * drafts are waiting for a review they cannot give.
 */
export async function countDraftDecisionsToReview(
  db: PrismaClient,
  userId: string,
  workspaceId: string,
): Promise<number> {
  const [meetingDrafts, agentDrafts] = await Promise.all([
    db.decision.count({ where: meetingDraftDecisionsToReviewWhere(userId, workspaceId) }),
    db.decision.findMany({
      where: scopeTo(agentDraftsToReviewWhere(userId), { workspaceId }),
      select: { projectId: true },
    }),
  ]);

  const draftsByProject = new Map<string | null, number>();
  for (const { projectId } of agentDrafts) {
    draftsByProject.set(projectId, (draftsByProject.get(projectId) ?? 0) + 1);
  }
  const editableCounts = await Promise.all(
    [...draftsByProject].map(async ([projectId, count]) => {
      const access = await getDecisionAccess(db, userId, {
        workspaceId,
        projectId,
        reviewState: "DRAFT",
        transcriptionSession: null,
      });
      return canEditDecision(access) ? count : 0;
    }),
  );
  return editableCounts.reduce((sum, count) => sum + count, meetingDrafts);
}

/**
 * QA tickets that are the user's to promote — assigned to them, or created
 * by them and unassigned (agent-shipped work commonly has no assignee) — in
 * any workspace they are a member of.
 */
export function qaTicketsWaitingOnMeWhere(
  userId: string,
): Prisma.TicketWhereInput {
  return {
    status: "QA",
    product: { workspace: buildWorkspaceAccessWhere(userId) },
    OR: [{ assigneeId: userId }, { assigneeId: null, createdById: userId }],
  };
}

interface PrRef {
  prUrl: string | null;
  workspaceId: string;
}

/**
 * Which tickets' PRs have merged — the strongest "promote this" signal for a
 * ticket still in QA, especially while the QA→DONE merge hook is unreliable.
 * Joins `Ticket.prUrl` against stored GitHubActivity webhook rows, matched
 * per workspace since those rows are stored per workspace. One query, and
 * none when no ticket has a PR. Shared by the inbox and `yourWork`.
 */
export async function mergedPrLookup(
  db: PrismaClient,
  tickets: PrRef[],
): Promise<(ticket: PrRef) => boolean> {
  const prUrls = tickets
    .map((t) => t.prUrl)
    .filter((url): url is string => !!url);
  const mergedRows = prUrls.length
    ? await db.gitHubActivity.findMany({
        where: {
          workspaceId: { in: [...new Set(tickets.map((t) => t.workspaceId))] },
          prUrl: { in: prUrls },
          prState: "merged",
        },
        select: { workspaceId: true, prUrl: true },
        distinct: ["workspaceId", "prUrl"],
      })
    : [];
  const merged = new Set(mergedRows.map((r) => `${r.workspaceId} ${r.prUrl}`));
  return (t) => !!t.prUrl && merged.has(`${t.workspaceId} ${t.prUrl}`);
}

/**
 * Assistant questions (ADR-0067, widened 2026-10-11): an Assistant's latest
 * run on an action asked **me** and paused. A run asks the person who
 * assigned the Action, or the Assistant's owner when nobody did
 * (`resolveRunQuestionRecipient`), so this is that rule as a filter: I
 * requested the run, or nobody did and the Assistant is mine. The owner of an
 * Assistant whose run asked someone else still sees it under Delegated (and
 * may still answer it), just not here. "Latest" means no resume run has been
 * created from it (`successors: none`); a reply on the action creates one and
 * the question leaves this list.
 */
export function assistantQuestionsWaitingOnMeWhere(userId: string): Prisma.AgentRunWhereInput {
  return {
    status: "WAITING_ON_OWNER",
    OR: [{ requestedById: userId }, { requestedById: null, agent: { ownerId: userId } }],
    successors: { none: {} },
    // Owning the Assistant is not a read grant on the action (same rule as
    // the Delegated tab): a revoked membership takes the question with it.
    action: buildActionAccessWhere(userId),
  };
}

/**
 * Each kind's WHERE, narrowed to one workspace when the inbox's filter picks
 * one. Without it, the same WHERE the sidebar badge counts.
 */
function waitingOnMeWheres(userId: string, startOfToday: Date, workspaceId?: string) {
  const inWorkspace = workspaceId ? actionInWorkspaceWhere(workspaceId) : null;
  return {
    decisions: scopeTo(decisionsAwaitingMeWhere(userId), workspaceId ? { workspaceId } : null),
    draftReviews: scopeTo(
      meetingsWithDraftsToReviewWhere(userId),
      workspaceId ? { workspaceId } : null,
    ),
    agentDrafts: scopeTo(agentDraftsToReviewWhere(userId), workspaceId ? { workspaceId } : null),
    qaTickets: scopeTo(
      qaTicketsWaitingOnMeWhere(userId),
      workspaceId ? { product: { workspaceId } } : null,
    ),
    overdueActions: scopeTo(myOverdueActionsWhere(userId, startOfToday), inWorkspace),
    assistantQuestions: scopeTo(
      assistantQuestionsWaitingOnMeWhere(userId),
      inWorkspace ? { action: inWorkspace } : null,
    ),
  };
}

export interface WaitingOnMeCounts {
  decisions: number;
  draftReviews: number;
  agentDrafts: number;
  qaTickets: number;
  overdueActions: number;
  assistantQuestions: number;
  /** Project driver questions still waiting for this person (feature "Project driver"). */
  driverQuestions: number;
  total: number;
}

/**
 * Totals per kind — backs the sidebar badge without loading any rows. With
 * `workspaceId`, the totals of that workspace alone (the inbox's filter).
 */
export async function countWaitingOnMe(
  db: PrismaClient,
  userId: string,
  startOfToday: Date,
  workspaceId?: string,
): Promise<WaitingOnMeCounts> {
  const where = waitingOnMeWheres(userId, startOfToday, workspaceId);
  const [decisions, draftReviews, agentDrafts, qaTickets, overdueActions, assistantQuestions, driverQuestions] =
    await Promise.all([
      db.decision.count({ where: where.decisions }),
      db.transcriptionSession.count({ where: where.draftReviews }),
      db.decision.count({ where: where.agentDrafts }),
      db.ticket.count({ where: where.qaTickets }),
      db.action.count({ where: where.overdueActions }),
      db.agentRun.count({ where: where.assistantQuestions }),
      db.driverQuestion.count({
        where: {
          userId,
          status: { in: [...WAITING_QUESTION_STATUSES] },
          ...(workspaceId ? { project: { workspaceId } } : {}),
        },
      }),
    ]);
  return {
    decisions,
    draftReviews,
    agentDrafts,
    qaTickets,
    overdueActions,
    assistantQuestions,
    driverQuestions,
    total:
      decisions + draftReviews + agentDrafts + qaTickets + overdueActions + assistantQuestions + driverQuestions,
  };
}

/** The rows for each kind (capped) plus the full counts, optionally in one workspace. */
export async function listWaitingOnMe(
  db: PrismaClient,
  userId: string,
  startOfToday: Date,
  workspaceId?: string,
) {
  const where = waitingOnMeWheres(userId, startOfToday, workspaceId);
  const [counts, decisionRows, meetingRows, agentDraftRows, ticketRows, actionRows, questionRows, driverQuestionRows] =
    await Promise.all([
      countWaitingOnMe(db, userId, startOfToday, workspaceId),
      db.decision.findMany({
        where: where.decisions,
        // Oldest first — the longest-open question is the most overdue.
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: WAITING_ROW_CAP,
        select: {
          id: true,
          number: true,
          statement: true,
          status: true,
          ownerId: true,
          createdAt: true,
          workspace: { select: { slug: true, name: true } },
          // Pending approver rows that are this user's to answer (ADR-0090).
          approvers: { where: myPendingApproverWhere(userId), select: { id: true } },
        },
      }),
      db.transcriptionSession.findMany({
        where: where.draftReviews,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: WAITING_ROW_CAP,
        select: {
          id: true,
          title: true,
          createdAt: true,
          workspace: { select: { slug: true, name: true } },
          _count: {
            select: { decisions: { where: { reviewState: "DRAFT" } } },
          },
        },
      }),
      db.decision.findMany({
        where: where.agentDrafts,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: WAITING_ROW_CAP,
        select: {
          id: true,
          number: true,
          statement: true,
          createdAt: true,
          workspaceId: true,
          projectId: true,
          workspace: { select: { slug: true, name: true } },
          createdBy: { select: { name: true, isAgent: true } },
        },
      }),
      db.ticket.findMany({
        where: where.qaTickets,
        // Oldest first — the longest-waiting item is the most urgent.
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: WAITING_ROW_CAP,
        select: {
          id: true,
          shortId: true,
          number: true,
          title: true,
          // Always QA when read; carried so the tab's status pill and picker
          // render the row's real value after an optimistic change.
          status: true,
          prUrl: true,
          updatedAt: true,
          product: {
            select: {
              slug: true,
              name: true,
              funTicketIds: true,
              workspaceId: true,
              workspace: { select: { slug: true, name: true } },
            },
          },
        },
      }),
      // A bounded window of the oldest overdue rows, re-sorted in memory
      // into the /today order (priority isn't sortable in SQL).
      db.action.findMany({
        where: where.overdueActions,
        orderBy: [
          { scheduledStart: { sort: "asc", nulls: "last" } },
          { dueDate: { sort: "asc", nulls: "last" } },
          { id: "asc" },
        ],
        take: OVERDUE_WINDOW,
        select: {
          id: true,
          name: true,
          status: true,
          priority: true,
          scheduledStart: true,
          dueDate: true,
          projectId: true,
          project: {
            select: {
              name: true,
              workspace: { select: { slug: true, name: true } },
            },
          },
          workspace: { select: { slug: true, name: true } },
        },
      }),
      db.agentRun.findMany({
        where: where.assistantQuestions,
        // Oldest question first — it has waited longest.
        orderBy: [{ lastEventAt: "asc" }, { id: "asc" }],
        take: WAITING_ROW_CAP,
        select: {
          id: true,
          lastEventAt: true,
          createdAt: true,
          agent: { select: { name: true, assistant: { select: { emoji: true } } } },
          action: {
            select: {
              id: true,
              name: true,
              workspace: { select: { slug: true, name: true } },
              project: { select: { name: true, workspace: { select: { slug: true, name: true } } } },
            },
          },
        },
      }),
      loadOpenQuestions(db, userId, { take: WAITING_ROW_CAP, workspaceId }),
    ]);

  const isMerged = await mergedPrLookup(
    db,
    ticketRows.map((t) => ({ prUrl: t.prUrl, workspaceId: t.product.workspaceId })),
  );

  // Confirm is gated like the draft's own banner: on edit access to the
  // decision. These drafts are meeting-less, so access turns on the workspace
  // role and the project alone — resolve each pair once.
  const editableByScope = new Map<string, Promise<boolean>>();
  const agentDraftEditable = await Promise.all(
    agentDraftRows.map((row) => {
      const key = `${row.workspaceId}:${row.projectId ?? ""}`;
      let editable = editableByScope.get(key);
      if (!editable) {
        editable = getDecisionAccess(db, userId, {
          workspaceId: row.workspaceId,
          projectId: row.projectId,
          reviewState: "DRAFT",
          transcriptionSession: null,
        }).then(canEditDecision);
        editableByScope.set(key, editable);
      }
      return editable;
    }),
  );

  // The WHERE already selected exactly the overdue set on the viewer's day;
  // only order it. Re-bucketing with partitionActions would re-derive "today"
  // in the server's timezone and drop rows the count includes.
  const overdue = [...actionRows].sort(compareOverdue);

  return {
    counts,
    decisions: decisionRows.map(({ number, ownerId, approvers, ...d }) => ({
      ...d,
      label: formatDecisionLabel(number),
      isOwner: ownerId === userId,
      /** Their approval is required and not yet given. */
      awaitingMyApproval: (approvers?.length ?? 0) > 0,
    })),
    draftReviews: meetingRows.map(({ _count, ...m }) => ({
      ...m,
      draftCount: _count.decisions,
    })),
    agentDrafts: agentDraftRows.map(({ number, createdBy, ...d }, index) => ({
      ...d,
      label: formatDecisionLabel(number),
      canEdit: agentDraftEditable[index] ?? false,
      // Your own Assistant is named; a draft Zoe logged as you is "Zoe".
      authorName: createdBy.isAgent ? (createdBy.name ?? "Your assistant") : "Zoe",
    })),
    qaTickets: ticketRows.map(({ prUrl, product, ...t }) => ({
      ...t,
      product: {
        slug: product.slug,
        name: product.name,
        funTicketIds: product.funTicketIds,
      },
      workspace: product.workspace,
      prMerged: isMerged({ prUrl, workspaceId: product.workspaceId }),
    })),
    overdueActions: overdue.slice(0, WAITING_ROW_CAP).map((a) => ({
      id: a.id,
      name: a.name,
      scheduledStart: a.scheduledStart,
      dueDate: a.dueDate,
      projectName: a.project?.name ?? null,
      workspace: a.workspace ?? a.project?.workspace ?? null,
    })),
    assistantQuestions: questionRows.map((r) => ({
      id: r.id,
      askedAt: r.lastEventAt ?? r.createdAt,
      assistantName: r.agent.assistant?.emoji ? `${r.agent.assistant.emoji} ${r.agent.name}` : r.agent.name,
      action: {
        id: r.action.id,
        name: r.action.name,
        projectName: r.action.project?.name ?? null,
        workspace: r.action.workspace ?? r.action.project?.workspace ?? null,
      },
    })),
    driverQuestions: driverQuestionRows.map((q) => ({
      id: q.id,
      number: q.number,
      label: q.label,
      text: q.text,
      recommendation: q.recommendation,
      parkProposed: q.parkProposed,
      askedAt: q.askedAt,
      projectName: q.project.name,
      path: q.path,
    })),
  };
}

export type WaitingOnMe = Awaited<ReturnType<typeof listWaitingOnMe>>;
