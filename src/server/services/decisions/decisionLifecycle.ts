/**
 * What a Decision's status change records and tells, in one place.
 *
 * `decisionService` (status menu, confirm, resolution drafts) and
 * `decisionApprovals` (the last required approval) both move a Decision to a
 * new status. Each move writes the same lifecycle entry to the activity feed
 * and, for the statuses a room hears about, the same outbound post
 * (ADR-0075). They call {@link recordDecisionStatusChange} so the two paths
 * cannot drift. It lives in its own module because the two services call each
 * other's rules and must not import each other.
 */

import type { DecisionStatus, PrismaClient } from "@prisma/client";
import { formatDecisionLabel } from "~/lib/decision-label";
import type { Principal } from "~/server/services/access/principal";
import { recordActivity, type ActivityAction } from "~/server/services/activity/recordActivity";
import { emitOutboundPost } from "~/server/services/outboundPosts/emit";
import { decisionEventForStatus } from "~/server/services/outboundPosts/producers/decision";

/** An agent, or an agent working under a person's identity (Zoe, gateways, voice). */
export function isAgentActing(principal: Principal): boolean {
  return principal.kind !== "human";
}

/** `D-0042 Title or statement`, as every decision event in the feed is titled. */
export function activityTitle(decision: { number: number; title?: string | null; statement: string }): string {
  return `${formatDecisionLabel(decision.number)} ${decision.title ?? decision.statement}`;
}

/** The activity action a move into `status` records, so the feed reads as a lifecycle. */
export function statusActivityAction(status: DecisionStatus): ActivityAction {
  switch (status) {
    case "ACCEPTED":
      return "accepted";
    case "SUPERSEDED":
      return "superseded";
    case "DEPRECATED":
      return "deprecated";
    default:
      return "status_changed";
  }
}

/**
 * Tell the bound room (ADR-0075). Only a person's act posts (D-0056), and who is
 * acting comes from the verified credential (`Principal`), never a label: an agent,
 * or an agent working under a person's identity, never causes a post. `setStatus` and
 * `confirmDraft` already refuse those principals (ADR-0071); this is the same rule
 * held again at the emit, so a new caller cannot post by accident. Like
 * `recordActivity`, this never fails the write.
 */
export async function emitDecisionPost(
  db: PrismaClient,
  input: { decisionId: string; event: string; userId: string; actorIsAgent: boolean },
): Promise<void> {
  try {
    await emitOutboundPost(db, {
      kind: "decision",
      subjectId: input.decisionId,
      event: input.event,
      actorUserId: input.userId,
      actorIsAgent: input.actorIsAgent,
    });
  } catch (error) {
    // `emitOutboundPost` already swallows; this is the belt to its braces. A decision
    // that was confirmed stays confirmed whether or not a room hears of it.
    console.error("[decisionService] outbound post emit failed:", error);
  }
}

export interface DecisionStatusChange {
  /** The decision after the write; `status` is the status it moved to. */
  decision: {
    id: string;
    workspaceId: string;
    number: number;
    title?: string | null;
    statement: string;
    status: DecisionStatus;
  };
  /** The status it moved from. */
  from: DecisionStatus;
  /** The person whose act this was. */
  userId: string;
  actorIsAgent: boolean;
  /** Extra activity metadata for this path (successor, source draft, approval). */
  metadata?: Record<string, unknown>;
}

/**
 * The side effects of a status change that has already been written: the
 * lifecycle entry in the activity feed (accepted / superseded / deprecated,
 * or a plain status change) and the outbound post for a status a room hears
 * about. Neither can fail the write.
 */
export async function recordDecisionStatusChange(db: PrismaClient, change: DecisionStatusChange): Promise<void> {
  const { decision } = change;
  await recordActivity(db, {
    workspaceId: decision.workspaceId,
    userId: change.userId,
    entityType: "decision",
    entityId: decision.id,
    action: statusActivityAction(decision.status),
    metadata: {
      title: activityTitle(decision),
      label: formatDecisionLabel(decision.number),
      from: change.from,
      to: decision.status,
      ...change.metadata,
    },
  });
  const event = decisionEventForStatus(decision.status);
  if (event) {
    await emitDecisionPost(db, {
      decisionId: decision.id,
      event,
      userId: change.userId,
      actorIsAgent: change.actorIsAgent,
    });
  }
}
