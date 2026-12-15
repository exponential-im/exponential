import { TRPCError } from "@trpc/server";
import type { Action, Prisma } from "@prisma/client";
import {
  getActionAccess,
  canEditAction,
} from "~/server/services/access/resolvers/actionResolver";
import {
  getProjectAccess,
  canEditProject,
} from "~/server/services/access/resolvers/projectResolver";
import { assertMayCloseAction } from "~/server/services/access/assistantLimits";
import { assertWorkspaceScopedRefs } from "~/server/services/access/workspaceRefs";
import { assertCanWriteToWorkspace } from "./workspaceGate";
import { nextKanbanOrder } from "./kanban";
import { assertLinkableBlockers, setActionBlockers } from "./dependencies";
import { validateScheduledTimes } from "~/lib/dateUtils";
import { recordActivity } from "~/server/services/activity/recordActivity";
import {
  logProjectActivity,
  PROJECT_ACTIVITY_TYPES,
} from "~/server/services/projectActivity";
import { actionUpdatePatchSchema, type ActionUpdatePatch } from "./schema";
import { deriveActionPatch, type ActionPatchTransitions } from "./deriveActionPatch";
import type { ActionWriteDeps } from "./types";
import { runAfterResponseReported } from "~/server/utils/runAfterResponse";

/** The stored row as it was before the write: what the lockstep, the diff and callers' side effects read. */
const snapshotSelect = {
  id: true,
  status: true,
  kanbanStatus: true,
  kanbanOrder: true,
  completedAt: true,
  scheduledStart: true,
  scheduledEnd: true,
  projectId: true,
  dueDate: true,
  workspaceId: true,
  name: true,
  description: true,
  priority: true,
  epicId: true,
  effortEstimate: true,
  project: { select: { workspaceId: true } },
} satisfies Prisma.ActionSelect;

export type ActionUpdateSnapshot = Prisma.ActionGetPayload<{ select: typeof snapshotSelect }>;

type ActionWithInclude<I> = I extends Prisma.ActionInclude
  ? Prisma.ActionGetPayload<{ include: I }>
  : Action;

export interface ApplyActionUpdateResult<TAction> {
  /** The row after the write, with the caller's `include` if it gave one. */
  action: TAction;
  /** The row before the write. */
  previous: ActionUpdateSnapshot;
  transitions: ActionPatchTransitions;
  /**
   * The module logged a column move on the board (status change + project
   * activity). A caller logging its own status diff skips it then, or one
   * completion shows twice in the project feed.
   */
  columnMoveLogged: boolean;
}

/** The states an Action is closed in: by its status, or by its column on the board. */
const CLOSED_STATUSES: ReadonlySet<string> = new Set(["COMPLETED", "CANCELLED", "DELETED"]);
const CLOSED_COLUMNS: ReadonlySet<string> = new Set(["DONE", "CANCELLED"]);

/**
 * Whether a write closes the Action: it moves the status to a closed one, or
 * it moves the card of an Action that stays open (a DRAFT, whose status never
 * follows the board) into a closed column. Re-seeding a finished Action on a
 * project move closes nothing.
 */
function closesAction({ statusChanged, nextStatus, kanbanChanged, nextKanbanStatus }: ActionPatchTransitions): boolean {
  if (CLOSED_STATUSES.has(nextStatus)) return statusChanged;
  return kanbanChanged && nextKanbanStatus != null && CLOSED_COLUMNS.has(nextKanbanStatus);
}

/** Keys the `updated` activity event never lists: identifiers and write attribution. */
const FIELDS_CHANGED_SKIP: ReadonlySet<string> = new Set([
  "lastUpdatedBy",
  "lastUpdatedSource",
]);

function fieldsChangedBetween(
  previous: ActionUpdateSnapshot,
  patch: Record<string, unknown>,
): string[] {
  const current = previous as unknown as Record<string, unknown>;
  return Object.keys(patch).filter((key) => {
    if (FIELDS_CHANGED_SKIP.has(key)) return false;
    const incoming = patch[key];
    if (incoming === undefined) return false;
    // Anything outside the snapshot is treated as changed.
    if (!(key in current)) return true;
    const existing = current[key];
    if (existing instanceof Date && incoming instanceof Date) {
      return existing.getTime() !== incoming.getTime();
    }
    return existing !== incoming;
  });
}

/**
 * Update an Action. The single implementation behind every update path.
 *
 * Gates on the central Action edit resolver, authorises any re-targeting (a
 * project move re-checks edit on the target, takes the target's workspace
 * and re-seeds the kanban column and order there; leaving the project
 * clears both; a bare workspace move needs a write role there), guards the
 * ticket and epic links against the effective workspace, applies
 * `deriveActionPatch` (the kanban ⇄ status lockstep, completed-at stamping,
 * the DRAFT / DELETED guards), writes once, then records the activity
 * event: `status_changed` when the coarse status moved, else `updated`
 * with the fields that actually changed. A real kanban column change also
 * records the `ActionStatusChange` analytics row and the project activity,
 * whichever procedure moved the card.
 *
 * `kanbanOrder` passes through untouched; a `priority` change without an
 * explicit order clears it so the board falls back to automatic sorting.
 *
 * An Assistant may not close an Action (`services/access/assistantLimits.ts`).
 *
 * Throws `TRPCError` (`NOT_FOUND`, `FORBIDDEN`, `BAD_REQUEST`) as the router
 * procedures did.
 */
export async function applyActionUpdate<
  I extends Prisma.ActionInclude | undefined = undefined,
>(
  deps: ActionWriteDeps,
  actionId: string,
  patch: ActionUpdatePatch,
  options?: { include?: I },
): Promise<ApplyActionUpdateResult<ActionWithInclude<I>>> {
  const { db, actor } = deps;

  // 1. Gate on the central resolver. The row is loaded separately below so
  //    the snapshot has exactly what the lockstep and the diff need.
  const access = await getActionAccess(db, actor.userId, actionId);
  if (!access) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Action not found" });
  }
  if (!canEditAction(access)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "You do not have permission to edit this action",
    });
  }

  const previous = await db.action.findUnique({
    where: { id: actionId },
    select: snapshotSelect,
  });
  if (!previous) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Action not found" });
  }

  const parsed = actionUpdatePatchSchema.safeParse(patch);
  if (!parsed.success) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "patch"}: ${issue.message}`)
        .join("; "),
    });
  }
  const { kanbanOrder, blockedByIds, ...columns } = parsed.data;

  // 2. Dates: resolve against the stored values for a partial patch. Moving
  //    the start past the end clears the end rather than refusing.
  const resolvedStart =
    columns.scheduledStart !== undefined ? columns.scheduledStart : previous.scheduledStart;
  const resolvedEnd =
    columns.scheduledEnd !== undefined ? columns.scheduledEnd : previous.scheduledEnd;
  if (resolvedStart && resolvedEnd && resolvedEnd < resolvedStart && columns.scheduledEnd === undefined) {
    columns.scheduledEnd = null;
  } else {
    validateScheduledTimes(resolvedStart, resolvedEnd);
  }

  // 3. Re-targeting. `projectId` and `workspaceId` are free-form input, and
  //    the gate above only proves the actor may edit the Action where it
  //    lives — not that they may move it somewhere else.
  let kanbanStatus: Prisma.ActionUncheckedUpdateInput["kanbanStatus"] = columns.kanbanStatus;
  let order: number | null | undefined = kanbanOrder;

  if (columns.projectId) {
    const [targetAccess, targetProject] = await Promise.all([
      getProjectAccess(db, actor.userId, columns.projectId),
      db.project.findUnique({
        where: { id: columns.projectId },
        select: { workspaceId: true },
      }),
    ]);
    if (!canEditProject(targetAccess)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "You don't have permission to move this action to that project",
      });
    }
    // The project's workspace wins over a caller-supplied one (same
    // precedence as create); only a personal project leaves it in play.
    if (targetProject?.workspaceId) {
      columns.workspaceId = targetProject.workspaceId;
    } else if (columns.workspaceId) {
      await assertCanWriteToWorkspace(db, actor.userId, columns.workspaceId);
    }
    // A move to a different project re-seeds the card there, unless the
    // caller placed it explicitly. The column follows the coarse status —
    // a finished Action lands in DONE, not TODO — so the move itself never
    // drives the lockstep.
    if (columns.projectId !== previous.projectId) {
      const seedStatus = columns.status ?? previous.status;
      kanbanStatus =
        columns.kanbanStatus ??
        (seedStatus === "COMPLETED"
          ? "DONE"
          : seedStatus === "CANCELLED"
            ? "CANCELLED"
            : "TODO");
      order = kanbanOrder ?? (await nextKanbanOrder(db, columns.projectId));
    }
  } else if (columns.projectId === null) {
    // Leaving the project: no board, no column, no order. The action keeps
    // the workspace it was in — including one it only had through the
    // project (a row whose own workspaceId was never set).
    if (previous.projectId !== null) {
      kanbanStatus = null;
      order = null;
    }
    if (columns.workspaceId) {
      await assertCanWriteToWorkspace(db, actor.userId, columns.workspaceId);
    } else if (
      columns.workspaceId === undefined &&
      previous.projectId !== null &&
      !previous.workspaceId &&
      previous.project?.workspaceId
    ) {
      // Not a move, so no workspace check (a project guest may detach too).
      columns.workspaceId = previous.project.workspaceId;
    }
  } else if (columns.workspaceId) {
    // Moving into a workspace by id alone. `null` falls through unchecked on
    // purpose: detaching an Action the actor can already edit grants nothing.
    await assertCanWriteToWorkspace(db, actor.userId, columns.workspaceId);
  }

  const effectiveWorkspaceId =
    columns.workspaceId ?? previous.workspaceId ?? previous.project?.workspaceId ?? null;

  // A Ticket link is a second read path into another product's data, so the
  // ticket must belong to a product in the Action's own workspace. NOT_FOUND
  // so the error does not confirm the id exists elsewhere.
  if (columns.ticketId) {
    const ticket = await db.ticket.findUnique({
      where: { id: columns.ticketId },
      select: { product: { select: { workspaceId: true } } },
    });
    if (!ticket || !effectiveWorkspaceId || ticket.product.workspaceId !== effectiveWorkspaceId) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Ticket not found" });
    }
  }

  // Same-workspace guard as create, against the workspace the Action will
  // have after any move above.
  if (columns.epicId) {
    await assertWorkspaceScopedRefs(db, actor.userId, effectiveWorkspaceId, {
      epicId: columns.epicId,
    });
  }

  // Blockers: readable actions in the effective workspace (ADR-0062). The
  // cycle check runs inside the write transaction, against the graph as it
  // stands at commit.
  if (blockedByIds !== undefined) {
    await assertLinkableBlockers(db, actor.userId, effectiveWorkspaceId, blockedByIds);
  }

  // 4. The lockstep.
  const derived = deriveActionPatch(previous, {
    status: columns.status,
    kanbanStatus,
  });

  // An Assistant proposes that an Action is done; a person closes it.
  if (closesAction(derived.transitions)) {
    await assertMayCloseAction(db, actor.userId);
  }

  const data: Prisma.ActionUncheckedUpdateInput = {
    ...columns,
    ...(kanbanStatus !== undefined ? { kanbanStatus } : {}),
    ...(order !== undefined ? { kanbanOrder: order } : {}),
    ...derived.data,
    ...(columns.priority !== undefined && order === undefined ? { kanbanOrder: null } : {}),
  };

  // 5. One write. Replacing the blocker set joins it in one transaction, so
  //    a refused edge (a cycle) leaves the row untouched too.
  let blockersChanged = false;
  const updated =
    blockedByIds === undefined
      ? await db.action.update({
          where: { id: actionId },
          data,
          include: options?.include,
        })
      : await db.$transaction(async (tx) => {
          blockersChanged = await setActionBlockers(tx, actionId, blockedByIds, actor.userId);
          return tx.action.update({
            where: { id: actionId },
            data,
            include: options?.include,
          });
        });
  const action = updated as unknown as ActionWithInclude<I>;

  // 6. Side effects, after the write. `recordActivity` never throws by
  //    contract; the `.catch` keeps instrumentation from breaking the
  //    caller's mutation if the helper is later refactored.
  const activityWorkspaceId =
    updated.workspaceId ?? previous.workspaceId ?? previous.project?.workspaceId ?? null;
  if (activityWorkspaceId) {
    if (derived.transitions.statusChanged) {
      await recordActivity(db, {
        workspaceId: activityWorkspaceId,
        userId: actor.userId,
        entityType: "action",
        entityId: actionId,
        action: "status_changed",
        metadata: { from: previous.status, to: derived.transitions.nextStatus },
      }).catch(() => {
        /* instrumentation failure is non-fatal */
      });
    } else {
      const fieldsChanged = fieldsChangedBetween(previous, columns);
      if (blockersChanged) fieldsChanged.push("blockedBy");
      if (fieldsChanged.length > 0) {
        await recordActivity(db, {
          workspaceId: activityWorkspaceId,
          userId: actor.userId,
          entityType: "action",
          entityId: actionId,
          action: "updated",
          metadata: { fieldsChanged },
        }).catch(() => {
          /* instrumentation failure is non-fatal */
        });
      }
    }
  }

  // A move between columns on the same board is what the PM analytics
  // (cycle time, lead time) and the project feed track, whichever procedure
  // moved the card. Re-seeding on a project move is not a move on any board.
  const projectMoved =
    columns.projectId !== undefined && columns.projectId !== previous.projectId;
  const nextKanbanStatus = derived.transitions.nextKanbanStatus;
  const columnMoveLogged = Boolean(
    derived.transitions.kanbanChanged && previous.kanbanStatus && nextKanbanStatus && !projectMoved,
  );
  if (columnMoveLogged && previous.kanbanStatus && nextKanbanStatus) {
    try {
      await db.actionStatusChange.create({
        data: {
          actionId,
          fromStatus: previous.kanbanStatus,
          toStatus: nextKanbanStatus,
          changedById: actor.userId,
        },
      });
    } catch (err: unknown) {
      console.error("Failed to record status change:", err);
    }

    const projectId = updated.projectId ?? previous.projectId;
    if (projectId) {
      runAfterResponseReported("applyActionUpdate.activityLog", () =>
        logProjectActivity(db, {
          projectId,
          actionId,
          type: PROJECT_ACTIVITY_TYPES.STATUS_CHANGED,
          fromValue: previous.kanbanStatus,
          toValue: nextKanbanStatus,
          changedById: actor.userId,
        }),
      );
    }
  }

  return { action, previous, transitions: derived.transitions, columnMoveLogged };
}
