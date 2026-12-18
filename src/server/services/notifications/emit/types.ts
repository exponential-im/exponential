import type { PrismaClient } from "@prisma/client";
import { type NOTIFICATION_CATEGORIES } from "./constants";
import type { NotificationCategory } from "./constants";

/**
 * Per-category subject payloads. Each carries exactly what its recipient
 * resolver and content builder need. New categories add a variant here and a
 * matching arm to the {@link EmitNotificationInput} union.
 */

/**
 * Agent run (ADR-0067): a run on an action finished (summary ready for review)
 * or stopped (failed, timed out). Recipients are the human who assigned and
 * the Assistant's owner; the actor is the Assistant's shadow user, so a
 * self-notification never happens. A question to the owner is NOT this
 * category — it travels as a Mention through the comment path.
 */
export interface AgentRunSubject {
  runId: string;
  actionId: string;
  outcome: "finished" | "stopped";
}

/**
 * Position assigned (ADR-0068, Agent PRD D9): the holders just added to a
 * Position. Recipients are the owners of the agents among them — a person is
 * accountable for their Assistant in a Position, so they are told when an
 * owner or admin appoints it, and can withdraw it. Human holders are not
 * notified by this category.
 */
export interface PositionAssignedSubject {
  positionId: string;
  /** Every holder added by this write (people and agents alike); only agents notify. */
  addedHolderUserIds: string[];
}

/**
 * Project driver: a change the DRI must know about. V1: `dri_changed`, sent to
 * the new DRI, who can turn the driver on again.
 */
export type ProjectDriverSubject =
  | {
      projectId: string;
      /** The one person told. */
      recipientUserId: string;
      reason: "dri_changed";
      previousDriId: string | null;
      /** ISO time of the change, fixed when it happened: the dedupe key's event id. */
      changedAt: string;
    }
  | {
      /** The desk's workspace: its project checks failed three days in a row, or its allowance is used up. */
      workspaceId: string;
      recipientUserId: string;
      reason: "check_failed" | "allowance";
      /** Fixed per event (a local date): the dedupe key's event id. */
      eventKey: string;
    };

/**
 * Assignment: the item and the users just assigned to it. The item is an
 * action (V1) or a ticket; exactly one of `actionId` / `ticketId` is set, and
 * the content builder and access gate branch on which.
 */
export type AssignmentSubject =
  | { actionId: string; ticketId?: undefined; assignedUserIds: string[] }
  | { ticketId: string; actionId?: undefined; assignedUserIds: string[] };

/**
 * Meeting participant added: a meeting (TranscriptionSession) and the workspace
 * members just linked to it as participants. Only member (userId) participants
 * are notifiable — CRM-contact / free-text people have no User account.
 */
export interface MeetingParticipantAddedSubject {
  sessionId: string;
  participantUserIds: string[];
}

/**
 * Page shared (ADR-0069, ADR-0080): a Page, in any mode, and the workspace
 * members just granted access to it. The access gate re-checks each still can
 * view the page.
 */
export interface PageSharedSubject {
  pageId: string;
  invitedUserIds: string[];
}

/**
 * Meeting shared (ADR-0092): a Meeting and the workspace members just granted
 * access to it. The access gate re-checks each still can view the meeting.
 */
export interface MeetingSharedSubject {
  sessionId: string;
  invitedUserIds: string[];
}

/**
 * Meeting notes ready: a meeting (TranscriptionSession) whose summary just
 * landed (null → value). Recipients are the meeting's team-member (userId)
 * participants, resolved from the participant rows by the resolver.
 */
export interface MeetingReadySubject {
  sessionId: string;
  /**
   * Draft-decisions variant (ADR-0060 V2): set when extraction produced
   * drafts for the meeting. Recipient is the meeting owner (who reviews
   * them), the content names the count, and the dedupe key is its own so
   * it never collides with the notes-ready emit.
   */
  draftDecisionCount?: number;
}

/**
 * Agenda ready (ADR-0059): a ceremony occurrence whose agenda was just
 * generated. Recipients are the ceremony's participants plus the members of
 * its team, resolved by the resolver; the acting user is dropped as always.
 */
export interface AgendaReadySubject {
  occurrenceId: string;
}

/**
 * Mention (V2): a comment on some target (action / ticket / feature / scope /
 * insight / page), already resolved to its workspace + display name +
 * deep-link. Recipients are parsed from the `@[Name](id)` markup and
 * membership-filtered by the resolver.
 */
export interface MentionSubject {
  /** Comment id — stabilises the dedup key per (comment, recipient). */
  commentId: string;
  commentContent: string;
  /** Pre-edit body: users already mentioned in it are skipped (no re-spam on edit). */
  previousContent?: string;
  workspaceId: string;
  workspaceSlug: string;
  workspaceName: string;
  /** Display name of the thing the comment is on (action name, feature name). */
  targetName: string;
  /** Workspace-relative deep link to the comment thread. */
  targetPath: string;
  /**
   * Set when the comment is on a KnowledgePage: recipients are then gated by
   * view access to that page, not workspace membership alone, so a mention on
   * an invite-only page (ADR-0069) never sends its title and preview to a
   * member who can't open it.
   */
  pageId?: string;
  /**
   * Set when the comment is on a Decision: recipients are gated by view
   * access to it (meeting and project visibility, ADR-0060), and a Decision
   * that is not confirmed notifies nobody.
   */
  decisionId?: string;
}

/**
 * Due-date reminder (V3): a specific owned action, a single reminder offset, and
 * the owner it fires for. The cron computes the (action, offset, owner) tuple
 * and its crossing; emit just delivers to that owner.
 */
export interface DueDateSubject {
  actionId: string;
  actionName: string;
  ownerUserId: string;
  /** Which reminderMinutesBefore offset this reminder is for (part of the dedup key). */
  offsetMinutes: number;
  dueDate: Date;
  workspaceId: string;
  workspaceSlug: string;
}

/**
 * Summary / digest (V4): a user's daily or weekly roll-up. The cron builds the
 * rendered digest (title + message) and passes it here; emit delivers it to the
 * subject user's enabled Summary channels. Not workspace-scoped.
 */
export interface SummarySubject {
  userId: string;
  /**
   * `shutdown` is the weekday end-of-day recap (Shutdown recap).
   * `driver_questions` is a project check's questions sent on their own, when
   * the Daily summary is off or already sent (feature "Project driver").
   */
  kind: "daily" | "weekly" | "shutdown" | "driver_questions";
  title: string;
  /** Plain-text rendering with bare URLs — what every channel gets by default. */
  message: string;
  /**
   * Optional markdown rendering of the same digest (ADR-0059). Persisted as
   * `metadata.markdown`; channels that render markdown prefer it (Matrix
   * sends it as-is, email renders it as the HTML body so links are linked
   * text), every other channel ignores it and sends `message`.
   */
  markdown?: string;
  /** Period id for dedup — e.g. "2026-07-23" (daily) or "2026-W30" (weekly). */
  periodKey: string;
  /**
   * Shutdown recap only: a line Matrix appends to the markdown, because a
   * reply reaches the agent there and nowhere else.
   */
  replyHint?: string;
  /**
   * Shutdown recap only: what the Matrix gateway stores beside the message in
   * the person's DM memory (the numbers → action ids), so a reply resolves.
   */
  agentContext?: string;
}

/**
 * Update review: a Workspace update draft is waiting for approval, or nothing
 * shipped this period (status EMPTY). The generator resolves the reviewers; the
 * content builder reads the update's current version, so a regenerated draft
 * notifies again.
 */
export interface UpdateReviewSubject {
  updateId: string;
  reviewerIds: string[];
}

/**
 * Billing: something about a workspace's plan or Assistant use that its
 * owners and admins have to act on. One event so far: the workspace's own
 * Anthropic key stopped working, so its Assistant is back on the monthly
 * allowance. Recipients are the workspace's owners and admins.
 */
export interface BillingSubject {
  workspaceId: string;
  event: "model_key_failing";
  /** The key's last four characters, so the reader can tell which key it is. Never more. */
  keyLast4: string;
  /** When the key was marked as failing: part of the dedup key, so one failure notifies once. */
  occurredAt: Date;
}

/**
 * Decision approval (ADR-0090): something happened on one required-approver
 * row of a Decision. `requested`, `reminder`, `cleared` and `removed` go to
 * the people who answer the row (the named member, or every person holding
 * the named Position); `declined` and `overdue` go to the Decision's owner.
 * The emitter works out the recipients; the access gate re-checks that each
 * can still view the Decision, and a Decision that is not confirmed notifies
 * nobody.
 */
export interface DecisionApprovalSubject {
  decisionId: string;
  kind: "requested" | "reminder" | "declined" | "cleared" | "removed" | "overdue";
  /** The `DecisionApprover` row this is about. */
  approverId: string;
  /** Its label: the person's name or the Position's title. */
  approverLabel: string;
  recipientUserIds: string[];
  /**
   * What makes this event distinct in the row's life, for the dedupe key: the
   * start of the response window (`requestedAt`) for a request, reminder or
   * overdue notice, and the time of the act otherwise. A cleared approval
   * starts a new window, so it can be requested and reminded again.
   */
  eventKey: string;
  /** `declined` only: the approver's reason, Markdown. */
  comment?: string;
}

/**
 * Draft decision (ADR-0070): an agent logged a meeting-less draft Decision,
 * which stays out of the Decision Log until a person confirms it. Goes to the
 * agent's owner, the same person the Inbox lists it for, and only while they
 * can still confirm it. A draft from a meeting is announced per meeting
 * (`meeting_ready`), and one Zoe logged while acting for a person is not
 * announced: that person asked for it in the chat.
 */
export interface DecisionDraftSubject {
  decisionId: string;
}

/**
 * Discriminated union pairing each category with its subject. `emitNotification`
 * narrows on `category`, so recipient resolvers and content builders get a
 * fully-typed subject with no casts.
 */
export type EmitNotificationInput = {
  db: PrismaClient;
  /** The user who performed the action — never notified about their own action. */
  actorUserId: string | null;
  /** When null/absent → immediate best-effort send. Future date → cron fires it. */
  scheduledFor?: Date | null;
  /**
   * Runs once for each recipient whose Notification this call created and who
   * has at least one enabled channel for it — not for one the dedupe key
   * already held. For side effects that must count one
   * delivery once, even when emits overlap.
   */
  onCreated?: (recipientId: string) => Promise<void>;
} & (
  | {
      category: typeof NOTIFICATION_CATEGORIES.ASSIGNMENT;
      subject: AssignmentSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.MENTION;
      subject: MentionSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.DUE_DATE;
      subject: DueDateSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.SUMMARY;
      subject: SummarySubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.MEETING_PARTICIPANT_ADDED;
      subject: MeetingParticipantAddedSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.MEETING_READY;
      subject: MeetingReadySubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.AGENDA_READY;
      subject: AgendaReadySubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.UPDATE_REVIEW;
      subject: UpdateReviewSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.PAGE_SHARED;
      subject: PageSharedSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.MEETING_SHARED;
      subject: MeetingSharedSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.AGENT_RUN;
      subject: AgentRunSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.POSITION_ASSIGNED;
      subject: PositionAssignedSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.BILLING;
      subject: BillingSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.DECISION_APPROVAL;
      subject: DecisionApprovalSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.DECISION_DRAFT;
      subject: DecisionDraftSubject;
    }
  | {
      category: typeof NOTIFICATION_CATEGORIES.PROJECT_DRIVER;
      subject: ProjectDriverSubject;
    }
);

/**
 * The rendered, channel-agnostic body of one notification for one recipient.
 * Channels adapt this to their wire format (push payload, email template, chat
 * message). `deeplink` is a workspace-relative path.
 */
export interface NotificationContent {
  category: NotificationCategory;
  title: string;
  message: string;
  /** Workspace-relative deep link, e.g. `/w/acme/actions/abc123`. */
  deeplink?: string;
  metadata?: Record<string, unknown>;
  /** Workspace the notification belongs to — drives the email override + matrix. */
  workspaceId: string;
  /** Stable per (event, recipient) — the dedup key on the Notification row. */
  dedupeKey: string;
}
