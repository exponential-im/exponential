import type { PrismaClient } from "@prisma/client";
import { NOTIFICATION_CATEGORIES } from "~/server/services/notifications/emit/constants";
import { decisionDraftDedupePrefix } from "~/server/services/notifications/emit/content";
import { emitAfterResponse } from "~/server/services/notifications/emit/emitAfterResponse";
// Type only: the module itself is loaded on first use (`loadEmitNotification`).
import type { emitNotification as EmitNotification } from "~/server/services/notifications/emit/emitNotification";

/**
 * The emit pipeline, loaded on first use. Its channels import the Prisma
 * singleton at module load, and the decision service is imported by unit
 * tests that run without one.
 */
let emitModule: Promise<{ emitNotification: typeof EmitNotification }> | undefined;
async function loadEmitNotification() {
  emitModule ??= import("~/server/services/notifications/emit/emitNotification");
  return (await emitModule).emitNotification;
}

/**
 * Tell the reviewer that an agent logged a meeting-less draft decision
 * (ADR-0070). The draft is in no list but the Inbox's, and it writes no
 * activity event, so without this nothing says it exists. The pipeline works
 * out who the reviewer is (the agent's owner) and drops anyone who cannot
 * confirm the draft; a draft a person logged through Zoe reaches nobody.
 */
export function notifyDraftDecisionLogged(
  db: PrismaClient,
  input: { decisionId: string; createdById: string },
): void {
  emitAfterResponse(
    "decision.draftNotification",
    async () =>
      (await loadEmitNotification())({
        db,
        actorUserId: input.createdById,
        category: NOTIFICATION_CATEGORIES.DECISION_DRAFT,
        subject: { decisionId: input.decisionId },
      }),
    { decisionId: input.decisionId },
  );
}

/**
 * Mark a draft's notification read once the draft is confirmed, rejected or
 * deleted: the job it asked for is done, so it must not keep the Inbox badge
 * up. Idempotent.
 */
export async function settleDraftDecisionNotification(
  db: PrismaClient,
  decisionId: string,
): Promise<void> {
  await db.notification.updateMany({
    where: {
      category: NOTIFICATION_CATEGORIES.DECISION_DRAFT,
      dedupeKey: { startsWith: decisionDraftDedupePrefix(decisionId) },
      readAt: null,
    },
    data: { readAt: new Date() },
  });
}
