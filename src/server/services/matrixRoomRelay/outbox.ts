import { Prisma, type PrismaClient } from "@prisma/client";
import { getPublicBaseUrlFromEnv } from "~/lib/urls";
import { FINAL_OUTBOX_KIND, OUTBOX_READ_LIMIT, ROOM_ACTION_SOURCE_TYPE, type RoomOutboxKind } from "./constants";
import { parseRoomActionSourceId } from "./sourceId";

type Db = PrismaClient | Prisma.TransactionClient;

/** Where in the room a run's posts go: the room, the thread and the mention the reactions go on. */
export interface RoomThreadPlace {
  roomId: string;
  threadRootEventId: string;
  mentionEventId: string;
}

/** The run, as the outbox needs it to place and word a row. */
const runSelect = {
  id: true,
  actionId: true,
  status: true,
  summary: true,
  error: true,
  executor: true,
  agent: {
    select: {
      name: true,
      owner: { select: { name: true } },
      assistant: { select: { name: true } },
    },
  },
  action: {
    select: {
      sourceType: true,
      sourceId: true,
      workspace: { select: { slug: true } },
      project: { select: { workspace: { select: { slug: true } } } },
    },
  },
} satisfies Prisma.AgentRunSelect;

type OutboxRun = Prisma.AgentRunGetPayload<{ select: typeof runSelect }>;

/** The link to the Room Action that every notice and failure carries. */
export function roomActionUrl(run: {
  actionId: string;
  action: { workspace: { slug: string } | null; project: { workspace: { slug: string } | null } | null };
}): string {
  const slug = run.action.workspace?.slug ?? run.action.project?.workspace?.slug ?? null;
  const base = getPublicBaseUrlFromEnv().replace(/\/$/, "");
  return slug ? `${base}/w/${slug}/actions/${run.actionId}` : `${base}/actions/${run.actionId}`;
}

/** "**Aria** (James's assistant):" — every relay message starts with it. */
export function speakerPrefix(run: Pick<OutboxRun, "agent">): string {
  const assistant = run.agent.assistant?.name ?? run.agent.name;
  const owner = run.agent.owner.name ?? "its owner";
  return `**${assistant}** (${owner}'s assistant)`;
}

/**
 * What the gateway posts for one change, or null when the change is a
 * reaction only. `detail` is the text the change carries that the run row
 * does not hold yet (the question of an ask).
 */
export function composeOutboxBody(run: OutboxRun, kind: RoomOutboxKind, detail?: string | null): string | null {
  const link = `[Open the Action](${roomActionUrl(run)})`;
  const owner = run.agent.owner.name ?? "The owner";
  switch (kind) {
    // Reactions only: ⏳ while queued, 👀 once a runner has it. A cancel
    // only clears them.
    case "queued":
    case "claimed":
    case "cancelled":
      return null;
    case "not_claimed":
      return (
        `${owner}'s Exponential app is not open. I've kept this question, and it runs when the app opens. ` +
        `${link} to run it in the cloud instead.`
      );
    case "waiting_on_owner":
      return `${speakerPrefix(run)} asks: ${detail?.trim() ?? "a question"}\n\n[Answer in Exponential](${roomActionUrl(run)})`;
    case "succeeded": {
      const summary = run.summary?.trim();
      return summary ? `${speakerPrefix(run)}: ${summary}` : `${speakerPrefix(run)}: I finished, but I wrote no summary. ${link}`;
    }
    case "failed":
      return `${speakerPrefix(run)} could not finish: ${run.error?.trim() ?? "the run failed"}. ${link}`;
    case "timed_out":
      return `${speakerPrefix(run)} stopped: ${run.error?.trim() ?? "the run went silent"}. ${link}`;
  }
}

/**
 * The place a run posts in: given (the mention that queued it), else the
 * place of the run's first outbox row, else the latest place of its Room
 * Action (a run resumed by the owner's answer has no row of its own yet), else
 * the thread the Room Action names (the root is then the mention too).
 */
async function resolvePlace(db: Db, run: OutboxRun, given?: RoomThreadPlace): Promise<RoomThreadPlace | null> {
  if (given) return given;
  const select = { roomId: true, threadRootEventId: true, mentionEventId: true } as const;
  const known =
    (await db.matrixRoomOutbox.findFirst({ where: { runId: run.id }, orderBy: { createdAt: "asc" }, select })) ??
    (await db.matrixRoomOutbox.findFirst({ where: { actionId: run.actionId }, orderBy: { createdAt: "desc" }, select }));
  if (known) return known;
  const key = run.action.sourceId ? parseRoomActionSourceId(run.action.sourceId) : null;
  if (!key) return null;
  return { roomId: key.roomId, threadRootEventId: key.threadRootEventId, mentionEventId: key.threadRootEventId };
}

/**
 * Record one change of a run in the Room outbox, when the run works a Room
 * Action; a no-op for every other run. Idempotent (`@@unique([runId, kind])`):
 * a change written twice — a retried finish, two sweeps — is one row.
 *
 * Best-effort by contract: the relay must never break a run's own state
 * write, so a failure is reported and swallowed. Returns the row id, or null
 * when nothing was written.
 */
export async function recordRoomRunChange(
  db: Db,
  input: { runId: string; kind: RoomOutboxKind; place?: RoomThreadPlace; detail?: string | null },
): Promise<string | null> {
  try {
    const run = await db.agentRun.findUnique({ where: { id: input.runId }, select: runSelect });
    if (run?.action.sourceType !== ROOM_ACTION_SOURCE_TYPE) return null;
    const place = await resolvePlace(db, run, input.place);
    if (!place) return null;
    const row = await db.matrixRoomOutbox.create({
      data: {
        runId: run.id,
        actionId: run.actionId,
        ...place,
        kind: input.kind,
        body: composeOutboxBody(run, input.kind, input.detail),
      },
      select: { id: true },
    });
    return row.id;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return null;
    // Loaded here, not at the top: the reporter imports the app's db client,
    // and the finish hook (which calls this) is loaded by many unit tests.
    console.error("[matrixRoomRelay] outbox write failed:", err);
    await import("~/server/utils/reportHandledErrorServer")
      .then(({ reportHandledErrorServer }) =>
        reportHandledErrorServer(err, {
          area: "matrixRoomRelay.outbox",
          kind: "RECORD_FAILED",
          context: { runId: input.runId, kind: input.kind },
        }),
      )
      .catch(() => {
        /* reporting is best-effort */
      });
    return null;
  }
}

/** How long a queued local room run waits for a runner before the room hears that the app is not open. */
export const NOT_CLAIMED_AFTER_MS = 60_000;

/**
 * The "app is not open" notice: one `not_claimed` row for every Room run on
 * the owner's machine (`LOCAL_CLI`) still queued 60 seconds after it was
 * made. Called each time the gateway reads the outbox (every 5 seconds), so
 * the notice is due within seconds of the minute. It never cancels or moves
 * the run: the run waits for the app, or for "Run it in the cloud instead".
 * A hosted run needs no notice: no app has to be open for it.
 */
export async function recordUnclaimedNotices(db: Db, now = new Date()): Promise<number> {
  const due = await db.agentRun.findMany({
    where: {
      status: "QUEUED",
      executor: "LOCAL_CLI",
      createdAt: { lte: new Date(now.getTime() - NOT_CLAIMED_AFTER_MS) },
      action: { sourceType: ROOM_ACTION_SOURCE_TYPE },
      roomOutbox: { none: { kind: "not_claimed" } },
    },
    orderBy: { createdAt: "asc" },
    take: OUTBOX_READ_LIMIT,
    select: { id: true },
  });
  let written = 0;
  for (const { id } of due) {
    if (await recordRoomRunChange(db, { runId: id, kind: "not_claimed" })) written += 1;
  }
  return written;
}

/** How far back `recordMissedFinals` looks: an older answer is stale in a chat room. */
export const MISSED_FINAL_WINDOW_MS = 24 * 60 * 60_000;

/**
 * The final rows the finish hook did not write: a cancel that skips the hook
 * (unassigning or retiring the Assistant), or a best-effort write that
 * failed. Without this the thread would show the run as queued forever, or
 * never get its answer. Called on each outbox read; a finish recording the
 * same row at the same time is settled by `@@unique([runId, kind])`.
 */
export async function recordMissedFinals(db: Db, now = new Date()): Promise<number> {
  const missed = await db.agentRun.findMany({
    where: {
      status: { in: ["SUCCEEDED", "FAILED", "TIMED_OUT", "CANCELLED"] },
      finishedAt: { gte: new Date(now.getTime() - MISSED_FINAL_WINDOW_MS) },
      action: { sourceType: ROOM_ACTION_SOURCE_TYPE },
      roomOutbox: { none: { kind: { in: Object.values(FINAL_OUTBOX_KIND) } } },
    },
    orderBy: { finishedAt: "asc" },
    take: OUTBOX_READ_LIMIT,
    select: { id: true, status: true },
  });
  let written = 0;
  for (const { id, status } of missed) {
    if (status === "QUEUED" || status === "RUNNING" || status === "WAITING_ON_OWNER") continue;
    if (await recordRoomRunChange(db, { runId: id, kind: FINAL_OUTBOX_KIND[status] })) written += 1;
  }
  return written;
}

export interface OutboxRow {
  id: string;
  runId: string;
  actionId: string;
  roomId: string;
  threadRootEventId: string;
  mentionEventId: string;
  kind: string;
  body: string | null;
  createdAt: Date;
}

/** The unposted rows, oldest first, for the gateway to post. */
export async function readRoomOutbox(db: Db, limit = OUTBOX_READ_LIMIT): Promise<OutboxRow[]> {
  return db.matrixRoomOutbox.findMany({
    where: { postedAt: null },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: {
      id: true,
      runId: true,
      actionId: true,
      roomId: true,
      threadRootEventId: true,
      mentionEventId: true,
      kind: true,
      body: true,
      createdAt: true,
    },
  });
}

/** Mark rows as posted. A row posted twice stays posted once. Returns how many changed. */
export async function acknowledgeRoomOutbox(db: Db, ids: string[], now = new Date()): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await db.matrixRoomOutbox.updateMany({
    where: { id: { in: ids }, postedAt: null },
    data: { postedAt: now },
  });
  return result.count;
}
