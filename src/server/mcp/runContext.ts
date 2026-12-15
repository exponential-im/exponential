/**
 * The Agent run a request to the hosted MCP endpoint may use the run tools
 * for (ADR-0091, decided 2026-12-14).
 *
 * A local agent's session talks to the app through `/api/mcp`. The three run
 * tools (`report_progress`, `ask_owner`, `finish_run`) exist for a request
 * only when it names a run with two headers, and that run:
 *
 *   - belongs to the agent the key authenticates,
 *   - runs on the owner's device (`executor = LOCAL_CLI`),
 *   - is `RUNNING`, and
 *   - is claimed by the runner the request names.
 *
 * Anything else gets the endpoint as it is without the headers: the ordinary
 * tools, and "Unknown tool" for a run tool. The run tools call
 * `agentRun.finish`, which checks the same things again before it writes.
 */

import type { PrismaClient } from "@prisma/client";
import type { RunContext } from "exponential-mcp/tools";

export const RUN_ID_HEADER = "x-exponential-run-id";
export const RUNNER_ID_HEADER = "x-exponential-runner-id";

/** `agentRun.claim` caps a runner id at 100 characters. */
const MAX_ID_CHARS = 100;

/**
 * A header value as the runner sent it. The runner percent-encodes both
 * values: a runner id is a device name, which is often not plain ASCII
 * ("James’s MacBook Pro"), and a header cannot carry that as it is.
 */
function headerValue(headers: Headers, name: string): string | null {
  const raw = headers.get(name)?.trim();
  if (!raw) return null;
  let value: string;
  try {
    value = decodeURIComponent(raw).trim();
  } catch {
    return null;
  }
  return value.length > 0 && value.length <= MAX_ID_CHARS ? value : null;
}

export async function resolveRunContext(
  db: Pick<PrismaClient, "agentRun">,
  request: { headers: Headers; tokenType?: string; userId: string },
): Promise<RunContext | null> {
  // Only an agent's own key works a run; a person's API token never does.
  if (request.tokenType !== "agent-key") return null;
  const runId = headerValue(request.headers, RUN_ID_HEADER);
  const runnerId = headerValue(request.headers, RUNNER_ID_HEADER);
  if (!runId || !runnerId) return null;

  const run = await db.agentRun.findFirst({
    where: {
      id: runId,
      status: "RUNNING",
      executor: "LOCAL_CLI",
      claimedBy: runnerId,
      agent: { shadowUserId: request.userId },
    },
    select: { id: true },
  });
  return run ? { runId: run.id, runnerId } : null;
}
