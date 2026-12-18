import { AccessControlService } from "~/server/services/access/AccessControlService";
import {
  canEditDecision,
  canViewDecision,
  getDecisionAccess,
} from "~/server/services/access/resolvers/decisionResolver";
import {
  canViewKnowledgePage,
  getKnowledgePageAccess,
} from "~/server/services/access/resolvers/knowledgePageResolver";
import {
  canViewTranscription,
  getTranscriptionAccess,
  TRANSCRIPTION_ACCESS_SELECT,
} from "~/server/services/access/resolvers/transcriptionResolver";
import { filterWorkspaceMembers } from "~/server/services/access/resolvers/workspaceResolver";
import type { ResourceType } from "~/server/services/access/types";
import { NOTIFICATION_CATEGORIES } from "./constants";
import type { EmitNotificationInput } from "./types";

/**
 * The resource a category's notification is *about* — used to gate recipients by
 * current access. Returns null when a category has no gateable resource (the
 * recipients are then passed through unchanged).
 */
function resolveResource(
  input: EmitNotificationInput,
): { type: ResourceType; id: string } | null {
  switch (input.category) {
    case NOTIFICATION_CATEGORIES.ASSIGNMENT:
      // A ticket assignment is gated by workspace membership instead, in
      // `filterRecipientsByAccess` (tickets are not an access-service resource).
      return input.subject.actionId !== undefined
        ? { type: "action", id: input.subject.actionId }
        : null;
    case NOTIFICATION_CATEGORIES.DUE_DATE:
      // Don't remind an owner who has lost access to the action.
      return { type: "action", id: input.subject.actionId };
    default:
      return null;
  }
}

/**
 * Drop any recipient who can no longer *view* the item the notification is
 * about — crafted or stale recipient lists must never leak content to someone
 * without access (PRD: "only notify recipients who still have access").
 */
export async function filterRecipientsByAccess(
  input: EmitNotificationInput,
  recipientIds: string[],
): Promise<string[]> {
  if (recipientIds.length === 0) return recipientIds;

  // Pages aren't an AccessControlService resource type — gate them through
  // the page resolver directly (grants admit in every mode; a restricted page
  // admits grantees only). A mention on a page comment is gated the same way.
  if (input.category === NOTIFICATION_CATEGORIES.PAGE_SHARED) {
    return filterByPageView(input.db, input.subject.pageId, recipientIds);
  }
  if (input.category === NOTIFICATION_CATEGORIES.MENTION && input.subject.pageId) {
    return filterByPageView(input.db, input.subject.pageId, recipientIds);
  }

  // Meetings go through the transcription resolver. Being a participant does
  // not open a restricted meeting (ADR-0092), so its title is not sent to one.
  if (
    input.category === NOTIFICATION_CATEGORIES.MEETING_PARTICIPANT_ADDED ||
    input.category === NOTIFICATION_CATEGORIES.MEETING_READY ||
    input.category === NOTIFICATION_CATEGORIES.MEETING_SHARED
  ) {
    return filterByMeetingView(input.db, input.subject.sessionId, recipientIds);
  }

  // Decisions aren't an AccessControlService resource either: gate them
  // through the decision resolver, which knows meeting and project visibility.
  if (input.category === NOTIFICATION_CATEGORIES.DECISION_APPROVAL) {
    return filterByDecisionView(input.db, input.subject.decisionId, recipientIds);
  }
  // A draft is told only to a person who can confirm it, which takes edit
  // access (ADR-0070).
  if (input.category === NOTIFICATION_CATEGORIES.DECISION_DRAFT) {
    return filterByDraftDecisionEdit(input.db, input.subject.decisionId, recipientIds);
  }
  // A mention on a Decision comment is gated the same way.
  if (input.category === NOTIFICATION_CATEGORIES.MENTION && input.subject.decisionId) {
    return filterByDecisionView(input.db, input.subject.decisionId, recipientIds);
  }

  if (
    input.category === NOTIFICATION_CATEGORIES.ASSIGNMENT &&
    input.subject.ticketId !== undefined
  ) {
    return filterByTicketView(input.db, input.subject.ticketId, recipientIds);
  }

  const resource = resolveResource(input);
  if (!resource) return recipientIds;

  const access = new AccessControlService(input.db);
  const results = await Promise.all(
    recipientIds.map(async (userId) => {
      const result = await access.canAccess({
        userId,
        resourceType: resource.type,
        resourceId: resource.id,
        permission: "view",
      });
      return result.allowed ? userId : null;
    }),
  );

  return results.filter((id): id is string => id !== null);
}

/**
 * Keep only the recipients who can currently view the ticket. A ticket is
 * readable by the members of its product's workspace (`loadTicketWithAccess`),
 * so that is the gate: a crafted or stale assignee outside the workspace is
 * never sent the ticket's title.
 */
async function filterByTicketView(
  db: EmitNotificationInput["db"],
  ticketId: string,
  recipientIds: string[],
): Promise<string[]> {
  const ticket = await db.ticket.findUnique({
    where: { id: ticketId },
    select: { product: { select: { workspaceId: true } } },
  });
  if (!ticket) return [];
  const members = await filterWorkspaceMembers(
    db,
    ticket.product.workspaceId,
    recipientIds,
  );
  return recipientIds.filter((id) => members.has(id));
}

/**
 * Keep only the recipients who can currently view the Decision. A Decision
 * that is not confirmed notifies nobody: a draft is invisible until a person
 * confirms it, and its statement must not travel in a notification first.
 */
async function filterByDecisionView(
  db: EmitNotificationInput["db"],
  decisionId: string,
  recipientIds: string[],
): Promise<string[]> {
  const decision = await db.decision.findUnique({
    where: { id: decisionId },
    select: {
      workspaceId: true,
      projectId: true,
      reviewState: true,
      transcriptionSession: { select: { id: true, userId: true, projectId: true, workspaceId: true, isInviteOnly: true } },
    },
  });
  if (decision?.reviewState !== "CONFIRMED") return [];
  const allowed = await Promise.all(
    recipientIds.map(async (userId) =>
      canViewDecision(await getDecisionAccess(db, userId, decision)) ? userId : null,
    ),
  );
  return allowed.filter((id): id is string => id !== null);
}

/**
 * Keep only the recipients who can confirm the draft Decision now. Only a
 * meeting-less draft: a meeting's drafts are reviewed, and announced, per
 * meeting.
 */
async function filterByDraftDecisionEdit(
  db: EmitNotificationInput["db"],
  decisionId: string,
  recipientIds: string[],
): Promise<string[]> {
  const decision = await db.decision.findUnique({
    where: { id: decisionId },
    select: { workspaceId: true, projectId: true, reviewState: true, transcriptionSessionId: true },
  });
  if (decision?.reviewState !== "DRAFT" || decision.transcriptionSessionId) return [];
  const allowed = await Promise.all(
    recipientIds.map(async (userId) =>
      canEditDecision(
        await getDecisionAccess(db, userId, {
          workspaceId: decision.workspaceId,
          projectId: decision.projectId,
          reviewState: "DRAFT",
          transcriptionSession: null,
        }),
      )
        ? userId
        : null,
    ),
  );
  return allowed.filter((id): id is string => id !== null);
}

/** Keep only the recipients who can currently view the Meeting. */
async function filterByMeetingView(
  db: EmitNotificationInput["db"],
  sessionId: string,
  recipientIds: string[],
): Promise<string[]> {
  const session = await db.transcriptionSession.findUnique({
    where: { id: sessionId },
    select: TRANSCRIPTION_ACCESS_SELECT,
  });
  if (!session) return [];
  const allowed = await Promise.all(
    recipientIds.map(async (userId) =>
      canViewTranscription(await getTranscriptionAccess(db, userId, session))
        ? userId
        : null,
    ),
  );
  return allowed.filter((id): id is string => id !== null);
}

/** Keep only the recipients who can currently view the KnowledgePage. */
async function filterByPageView(
  db: EmitNotificationInput["db"],
  pageId: string,
  recipientIds: string[],
): Promise<string[]> {
  const page = await db.knowledgePage.findUnique({
    where: { id: pageId },
    select: {
      id: true,
      createdById: true,
      projectId: true,
      workspaceId: true,
      isInviteOnly: true,
      databaseId: true,
    },
  });
  if (!page) return [];
  const allowed = await Promise.all(
    recipientIds.map(async (userId) =>
      canViewKnowledgePage(await getKnowledgePageAccess(db, userId, page))
        ? userId
        : null,
    ),
  );
  return allowed.filter((id): id is string => id !== null);
}
