import { TRPCError } from "@trpc/server";
import type { PrismaClient } from "@prisma/client";
import { parseDecisionLabel } from "~/lib/decision-label";
import {
  canEditDecision,
  canViewDecision,
  getDecisionAccess,
} from "~/server/services/access";

/**
 * Loading one Decision and checking the caller against it: the two steps
 * every row-level decision procedure starts with. Shared by the `decision`
 * and `decisionComment` routers so both answer "who may see this row" the
 * same way (the resolver's answer, never inline logic).
 */

/** The subject columns the resolver needs, loaded once per row read. */
export const decisionAccessSubjectSelect = {
  id: true,
  workspaceId: true,
  projectId: true,
  reviewState: true,
  transcriptionSession: {
    select: { id: true, userId: true, projectId: true, workspaceId: true, isInviteOnly: true },
  },
} as const;

/**
 * Load the row a procedure acts on, by id or by its `D-0006` label (any
 * case, any zero padding). A label resolves within the workspace and
 * includes drafts — the caller still runs `ensureDecisionAccess`, which is
 * what keeps a draft to the people who may confirm it. Rejected rows are
 * never resolved by label: a label is something people read and pass
 * around, and a rejected draft is a refusal, not a decision. Always hand
 * the service `subject.id`, never the raw reference.
 */
export async function loadDecisionSubject(
  db: PrismaClient,
  workspaceId: string,
  decisionRef: string,
) {
  const number = parseDecisionLabel(decisionRef);
  const decision = await db.decision.findFirst({
    where:
      number !== null
        ? { workspaceId, number, reviewState: { not: "REJECTED" } }
        : { id: decisionRef, workspaceId },
    select: decisionAccessSubjectSelect,
  });
  if (!decision) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Decision not found" });
  }
  return decision;
}

export type DecisionSubject = Awaited<ReturnType<typeof loadDecisionSubject>>;

/** Throwing wrapper around the decision resolver for one row. */
export async function ensureDecisionAccess(
  db: PrismaClient,
  userId: string,
  decision: DecisionSubject,
  permission: "view" | "edit",
) {
  const access = await getDecisionAccess(db, userId, decision);
  const allowed =
    permission === "view" ? canViewDecision(access) : canEditDecision(access);
  if (allowed) return access;
  throw new TRPCError({
    code: permission === "view" ? "NOT_FOUND" : "FORBIDDEN",
    message:
      permission === "view"
        ? "Decision not found"
        : "You do not have edit access to this decision",
  });
}
