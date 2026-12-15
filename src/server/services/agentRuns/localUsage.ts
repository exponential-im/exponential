/**
 * The usage record of a run that a local runner worked (ADR-0091).
 *
 * A `LOCAL_CLI` run is paid for by its owner's own plan, not by this install.
 * So the ledger gets one `UsageEvent` with `onOwnKey` true and zero cost: the
 * run is on record, and `recordUsage` never adds an own-key event to the
 * workspace's monthly counter (`WorkspaceUsagePeriod`). The token counts stay
 * in `AgentRun.usage`; a reader joins the two through `refId`.
 *
 * Call it once, after the guarded write that finished the run has won. A
 * hosted (`MASTRA`) run is metered by the dispatcher and gets nothing here.
 * Like the ledger itself it never throws, and it does nothing (not even a
 * read) on an install that does not meter.
 */
import type { PrismaClient } from "@prisma/client";

import { isMeteringOn, resolveBillingMode } from "~/server/services/billing/config";
import { recordUsage, type MeteringOptions } from "~/server/services/billing/usage";

export interface LocalRunUsage {
  runId: string;
  /** What the runner sent with `agentRun.finish`. Only `model` is read. */
  usage?: Record<string, unknown>;
}

/** Returns true when the event was written. */
export async function recordLocalRunUsage(
  db: PrismaClient,
  input: LocalRunUsage,
  options: MeteringOptions = {},
): Promise<boolean> {
  if (!isMeteringOn(resolveBillingMode(options.env ?? process.env))) return false;

  try {
    const run = await db.agentRun.findUnique({
      where: { id: input.runId },
      select: {
        executor: true,
        // `AgentRun` has no workspace of its own: it is the action's (as finish.ts).
        action: { select: { workspaceId: true, project: { select: { workspaceId: true } } } },
      },
    });
    if (run?.executor !== "LOCAL_CLI") return false;

    const workspaceId = run.action.workspaceId ?? run.action.project?.workspaceId;
    if (!workspaceId) return false;

    const model = input.usage?.model;
    return await recordUsage(
      db,
      {
        workspaceId,
        source: "AGENT_RUN",
        modelId: typeof model === "string" && model.trim() ? model.trim() : null,
        costMicros: 0,
        onOwnKey: true,
        refId: input.runId,
      },
      options,
    );
  } catch (error) {
    console.error("[billing] Failed to record a local run's usage", {
      runId: input.runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
