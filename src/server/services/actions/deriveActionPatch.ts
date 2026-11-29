import type { ActionStatus } from "@prisma/client";
import type { ActionCoarseStatus } from "./schema";

/** The columns the lockstep reads from the stored row. */
export interface ActionPatchCurrent {
  status: string;
  kanbanStatus: ActionStatus | null;
  completedAt: Date | null;
}

/** The columns the lockstep reads from the incoming patch. */
export interface ActionPatchInput {
  status?: ActionCoarseStatus;
  /** A column, or `null` when the Action is leaving its project. */
  kanbanStatus?: ActionStatus | null;
}

export interface ActionPatchTransitions {
  /**
   * The card is moving to a different column, not being re-sent — by the
   * caller's `kanbanStatus` or by the status → column sync. Clearing the
   * column (`kanbanStatus: null`, leaving a project) is not a move.
   */
  kanbanChanged: boolean;
  /** The column the row will have after the write (`null`: no board). */
  nextKanbanStatus: ActionStatus | null;
  /** The coarse status the row will have after the write. */
  nextStatus: string;
  /** The coarse status is actually changing. */
  statusChanged: boolean;
  /** Entering COMPLETED from something else. */
  completing: boolean;
  /** Leaving COMPLETED for something else. */
  uncompleting: boolean;
}

export interface DerivedActionPatch {
  /**
   * Columns to write on top of the caller's patch: `status`, `completedAt`,
   * and `kanbanStatus` when the status → column sync moves the card.
   */
  data: { status?: ActionCoarseStatus; completedAt?: Date | null; kanbanStatus?: ActionStatus };
  transitions: ActionPatchTransitions;
}

/** Coarse statuses a kanban move may drive. DRAFT and DELETED never move. */
const SYNCABLE_STATUSES: ReadonlySet<string> = new Set(["ACTIVE", "COMPLETED", "CANCELLED"]);

function statusForKanban(kanbanStatus: ActionStatus): ActionCoarseStatus {
  if (kanbanStatus === "DONE") return "COMPLETED";
  if (kanbanStatus === "CANCELLED") return "CANCELLED";
  return "ACTIVE";
}

/**
 * The kanban ⇄ status lockstep, completed-at stamping and legacy backfill,
 * in one pure function. No I/O; exported for tests and `applyActionUpdate`.
 *
 * Rules, with `updateKanbanStatus` as the reference behaviour:
 *
 * - Kanban → status: moving a card to DONE completes the coarse status, to
 *   CANCELLED cancels it, and out of DONE on a real column change
 *   reactivates it. Re-sending the current column is a no-op on `status` and
 *   `completedAt`, so an unrelated full-payload edit cannot resurrect a
 *   completed Action.
 * - Status → kanban (D-0101), only for a card on a board and only when the
 *   patch doesn't set `kanbanStatus` itself (an explicit column wins):
 *   completing moves the card to DONE; leaving COMPLETED (reopen) while it
 *   sits in DONE moves it to TODO (CANCELLED when it is being cancelled).
 * - Toward DONE / CANCELLED the sync fires even without a column change, so
 *   a legacy row whose column already says DONE but whose status never
 *   followed is repaired.
 * - DRAFT and DELETED rows never move through a kanban move.
 * - An explicit `patch.status` always wins over the sync.
 * - `completedAt` is stamped on entering COMPLETED when the row has none
 *   (backfilling legacy DONE-with-null rows), cleared on going back to
 *   ACTIVE or on to CANCELLED and on leaving the DONE column on a real move
 *   (even when the status never followed — the legacy shape), kept through
 *   DELETED and DRAFT, and otherwise untouched.
 */
export function deriveActionPatch(
  current: ActionPatchCurrent,
  patch: ActionPatchInput,
): DerivedActionPatch {
  const callerKanbanChanged =
    patch.kanbanStatus != null && patch.kanbanStatus !== current.kanbanStatus;

  let nextStatus: string = current.status;
  if (patch.status !== undefined) {
    nextStatus = patch.status;
  } else if (patch.kanbanStatus && SYNCABLE_STATUSES.has(current.status)) {
    const synced = statusForKanban(patch.kanbanStatus);
    if (synced !== "ACTIVE" || callerKanbanChanged) nextStatus = synced;
  }

  const statusChanged = nextStatus !== current.status;
  const completing = nextStatus === "COMPLETED" && current.status !== "COMPLETED";
  const uncompleting = current.status === "COMPLETED" && nextStatus !== "COMPLETED";

  const data: DerivedActionPatch["data"] = {};
  if (statusChanged || patch.status !== undefined) {
    data.status = nextStatus as ActionCoarseStatus;
  }

  // Status → column. Only a card already on a board moves, and only when the
  // caller left the column alone.
  let syncedKanban: ActionStatus | undefined;
  if (patch.kanbanStatus === undefined && current.kanbanStatus !== null && statusChanged) {
    if (completing && current.kanbanStatus !== "DONE") {
      syncedKanban = "DONE";
    } else if (uncompleting && current.kanbanStatus === "DONE" && SYNCABLE_STATUSES.has(nextStatus)) {
      syncedKanban = nextStatus === "CANCELLED" ? "CANCELLED" : "TODO";
    }
  }
  if (syncedKanban) data.kanbanStatus = syncedKanban;
  const kanbanChanged = callerKanbanChanged || syncedKanban !== undefined;
  const nextKanbanStatus =
    syncedKanban ?? (patch.kanbanStatus !== undefined ? patch.kanbanStatus : current.kanbanStatus);

  // The stamp is cleared when the Action stops being completed as a live
  // thing — back to ACTIVE or on to CANCELLED — and also when a card leaves
  // DONE on a real move while its status never followed (the legacy shape),
  // or the row keeps showing in "completed today". DELETED and DRAFT are
  // archival: a soft-deleted completed Action keeps its timestamp.
  const leavingDoneColumn =
    callerKanbanChanged && patch.kanbanStatus !== "DONE" && SYNCABLE_STATUSES.has(current.status);
  const clearsStamp =
    nextStatus !== "COMPLETED" &&
    ((uncompleting && (nextStatus === "ACTIVE" || nextStatus === "CANCELLED")) ||
      (patch.status === undefined && leavingDoneColumn));

  if (nextStatus === "COMPLETED" && !current.completedAt) {
    data.completedAt = new Date();
  } else if (clearsStamp && current.completedAt) {
    data.completedAt = null;
  }

  return {
    data,
    transitions: {
      kanbanChanged,
      nextKanbanStatus,
      nextStatus,
      statusChanged,
      completing,
      uncompleting,
    },
  };
}
