/**
 * What an Assistant may never do on its own (ADR-0067, ADR-0071, ADR-0091 §3):
 * close an Action, or delete a record. It proposes; a person does it.
 *
 * The limit follows the **credential**, not the run. An Assistant's shadow
 * user signs in only to work a run: with a runner key on the owner's device
 * (`LOCAL_CLI`), or with the run's `agent-context` JWT (hosted). So every call
 * it makes is a run's call, and nothing the caller sends (a run header, a
 * `source`) can switch the limit off. In chat an Assistant works under the
 * person's own identity, where the person confirms, so chat is not limited.
 * Other External agents are not limited either: completing Actions is their
 * documented convention (`dev-docs/AGENT_RUNS.md`).
 *
 * Two enforcement points:
 *
 * - `assertMayCloseAction`, called by `applyActionUpdate`, the one
 *   implementation behind every route that changes an Action's status;
 * - `assertMayCallProcedure`, called by `protectedProcedure` and
 *   `apiKeyMiddleware`, for the procedures in `ASSISTANT_REFUSED_PROCEDURES`.
 *   Deletes have no shared service to put the rule in, so the list is explicit
 *   and `assistantLimits.test.ts` fails when a new delete, or a new route to a
 *   sync that writes Actions, is not classified.
 */

import type { PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";

type Db = Pick<PrismaClient, "externalAgent">;

/**
 * Whether this user is an Assistant's shadow user. A retired Assistant still
 * counts: it keeps its row (ADR-0072), and a key it should no longer have must
 * not gain rights by the retirement.
 */
export async function isAssistantUser(db: Db, userId: string): Promise<boolean> {
  const agent = await db.externalAgent.findFirst({
    where: { shadowUserId: userId, assistant: { isNot: null } },
    select: { id: true },
  });
  return agent != null;
}

/**
 * Full tRPC paths an Assistant is refused. Human-only procedures are not
 * listed: they already refuse every agent.
 */
export const ASSISTANT_REFUSED_PROCEDURES: ReadonlySet<string> = new Set([
  // Work: actions, projects, goals, planning
  "action.bulkDelete",
  "project.delete",
  "projectUpdate.delete",
  "mastra.deleteProject",
  "goal.deleteGoal",
  "goalUpdate.deleteUpdate",
  "okr.delete",
  "mastra.deleteOkrObjective",
  "mastra.deleteOkrKeyResult",
  "epic.delete",
  "list.delete",
  "view.delete",
  "habit.deleteHabit",
  "weeklyPlanning.removeWeeklyOutcome",
  "tag.delete",
  "tag.deleteTicketLabelRule",
  "taskSchedule.delete",
  "timeEntry.delete",
  "availability.clear",
  "availability.remove",

  // Comments and their images
  "actionComment.deleteComment",
  "actionComment.removeImage",
  "blogComment.deleteComment",
  "decisionComment.delete",
  "goalComment.deleteComment",
  "okr.deleteGoalComment",
  "okr.deleteKeyResultComment",
  "pageComment.delete",
  "product.featureComment.delete",
  "product.insight.deleteComment",
  "product.ticket.deleteComment",

  // Product
  "product.product.delete",
  "product.product.removeLogo",
  "product.feature.delete",
  "product.feature.bulkDelete",
  "product.feature.deleteArea",
  "product.feature.deleteRequirement",
  "product.feature.deleteScope",
  "product.feature.deleteUserStory",
  "product.ticket.delete",
  "product.ticket.bulkDelete",
  "product.ticket.deleteTemplate",
  "product.cycle.delete",
  "product.cycle.deleteChangelogDraft",
  "product.cycleBrief.requestRemoveExclusion",
  "product.cycleBrief.requestRemoveOutcome",
  "product.insight.delete",
  "product.research.delete",
  "product.research.deleteInsight",
  "product.retrospective.delete",
  "product.ticketSync.disconnect",

  // Knowledge: pages, databases, documents, meetings, decisions
  "page.delete",
  "database.delete",
  "database.deleteRow",
  "database.removeProperty",
  "database.removeView",
  "document.delete",
  "resource.delete",
  "knowledgeChunk.deleteForSource",
  "decision.deleteDraft",
  "transcription.deleteTranscription",
  "transcription.bulkDeleteTranscriptions",
  "transcription.discardDraftActions",
  "transcription.discardDraftFeatures",
  // Regenerating a meeting's actions first deletes every action it has.
  "transcription.toggleActionGeneration",

  // CRM
  "crmContact.delete",
  "crmContact.bulkDelete",
  // Merging deletes the contact that is merged away.
  "crmContact.merge",
  "crmContact.removeScreenshot",
  "crmOrganization.delete",
  "crmAutomation.remove",
  "crmApi.contactDelete",
  "crmApi.dealDelete",
  "pipeline.deleteDeal",
  "pipeline.deleteStage",
  "collection.delete",
  "form.remove",
  "broadcast.remove",
  "whatsapp.deleteTemplate",

  // Workspace, teams, workflows, connections
  "workspace.delete",
  "workspace.removeLogo",
  "team.delete",
  "workflow.delete",
  "workflowPipeline.deleteDefinition",
  "projectWorkflow.delete",
  "calendar.deleteEvent",
  "calendar.disconnect",
  "calendar.removeFeed",
  "ceremony.removeAgendaFromMatrix",
  "emailIn.remove",
  "slack.removeChannelConfig",
  "featureRequest.merge",

  // Not deletes by name, but a route to one, or to closing an Action without
  // `applyActionUpdate`.
  "tools.chat", // its tools set an Action's status and delete Actions directly
  // A sync writes the external status, COMPLETED and DELETED included, onto
  // Actions directly. These are all the routes that start one.
  "workflow.run",
  "workflow.smartSync",
  "projectWorkflow.execute",
  // Confirming a finished run is the owner's step. It also stamps the run
  // reviewed before it completes the Action, so refusing only the completion
  // would still clear the run from the owner's inbox.
  "inbox.reviewDelegated",
]);

/**
 * Refuse an Assistant a procedure on the list. The lookup runs only for a
 * listed procedure, so every other call costs nothing.
 */
export async function assertMayCallProcedure(
  db: Db,
  input: { path: string; userId: string },
): Promise<void> {
  if (!ASSISTANT_REFUSED_PROCEDURES.has(input.path)) return;
  if (await isAssistantUser(db, input.userId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "An Assistant can't do this: it deletes a record or confirms finished work. Say in your summary, " +
        "or ask, what should be deleted or confirmed and why. A person does it.",
    });
  }
}

/** Refuse an Assistant a write that closes an Action. */
export async function assertMayCloseAction(db: Db, userId: string): Promise<void> {
  if (await isAssistantUser(db, userId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "An Assistant can't complete, cancel or delete an action. Finish the run and say the action is " +
        "ready to close. A person confirms it.",
    });
  }
}
