/**
 * The usage record of a chat turn that a local agent worked (ADR-0091 §5).
 *
 * Its owner's own plan paid for it, not this install. So the ledger gets one
 * own-key `UsageEvent` with zero cost: the turn is on record, and it never
 * counts toward the workspace's allowance. The token counts stay in the stored
 * turn (`AiInteractionHistory.tokenUsage`), which `refId` names.
 *
 * The same rule for Agent runs is in `agentRuns/localUsage.ts`. Like the ledger
 * itself this never throws, and does nothing on an install that does not meter.
 */
import type { PrismaClient } from "@prisma/client";

import { recordUsage, resolveMeteredWorkspaceId, type MeteringOptions } from "./usage";

export interface LocalChatTurnUsage {
  /** The stored turn's id. */
  interactionId: string;
  userId: string;
  /** Verified as one the person belongs to. Without one, their Personal workspace. */
  workspaceId?: string;
  model?: string;
}

/** Returns true when the event was written. */
export async function recordLocalChatTurnUsage(
  db: PrismaClient,
  turn: LocalChatTurnUsage,
  options: MeteringOptions = {},
): Promise<boolean> {
  const workspaceId = await resolveMeteredWorkspaceId(db, turn, options);
  if (!workspaceId) return false;
  return recordUsage(
    db,
    {
      workspaceId,
      source: "CHAT",
      modelId: turn.model?.trim() ? turn.model.trim() : null,
      costMicros: 0,
      onOwnKey: true,
      refId: turn.interactionId,
    },
    options,
  );
}
