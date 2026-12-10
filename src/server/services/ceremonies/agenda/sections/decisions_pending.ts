/**
 * `decisions_pending`: OPEN and PROPOSED Decisions (ADR-0060) in scope,
 * oldest first, confirmed rows only. Scope is `decisionsPendingScope`: the
 * ceremony's projects (linked, or added by its scope rule, `../scope.ts`)
 * plus the Decisions that belong to no project, else its
 * product, else the whole workspace. An OPEN decision is an open question;
 * "carried N times" is derived from how many occurrences it has sat on.
 * Only Decisions the whole workspace may read are listed
 * (`buildWorkspaceAudienceDecisionWhere`), as in `decisions_made`: the
 * statement and owner are copied into a snapshot every workspace member
 * sees, so one behind a restricted project or a private recording stays off
 * the agenda. That holds for a ceremony scoped to a restricted project too:
 * its occurrence page is readable by every workspace member, so the
 * project's own pending Decisions are left out.
 */
import { formatDecisionLabel } from "~/lib/decision-label";
import type { AgendaItem, SectionModule } from "../types";
import { readAgendaSnapshot } from "../types";
import { buildWorkspaceAudienceDecisionWhere } from "~/server/services/access/resolvers/decisionResolver";
import type { Prisma } from "@prisma/client";
import { scopeProjectIds } from "../scope";

/**
 * Which Decisions a ceremony's agenda raises, before the audience filter.
 *
 * - Linked to projects: those projects' Decisions, plus every Decision with
 *   no project. A Decision filed against no project is a workspace (or
 *   product) question, and the room that reviews the projects is where it
 *   gets answered; dropping it left Syntrofi's open questions off their
 *   weekly agenda (2026-12-10).
 * - A product: its Decisions and the ones with no product.
 * - Neither: the whole workspace.
 *
 * With a product, the no-project Decisions are still held to that product
 * (or to none), so a product's room never lists another product's questions.
 */
export function decisionsPendingScope(
  ceremony: { productId: string | null },
  projectIds: string[],
): Prisma.DecisionWhereInput {
  const product: Prisma.DecisionWhereInput = ceremony.productId
    ? { OR: [{ productId: ceremony.productId }, { productId: null }] }
    : {};
  if (!projectIds.length) return product;
  return { OR: [{ projectId: { in: projectIds } }, { projectId: null, ...product }] };
}

export const decisionsPendingSection: SectionModule = {
  type: "decisions_pending",
  async run(ctx, section) {
    const decisions = await ctx.db.decision.findMany({
      where: {
        status: { in: ["OPEN", "PROPOSED"] },
        AND: [
          // The statement is copied into a snapshot every workspace member
          // sees, so only Decisions every member may read (confirmed, in
          // this workspace, not behind a restricted project or private meeting).
          buildWorkspaceAudienceDecisionWhere(ctx.workspaceId),
          decisionsPendingScope(ctx.ceremony, scopeProjectIds(ctx)),
        ],
      },
      select: {
        id: true,
        number: true,
        statement: true,
        status: true,
        createdAt: true,
        owner: { select: { name: true } },
        goal: { select: { id: true, title: true } },
        keyResult: { select: { id: true, title: true, goalId: true, goal: { select: { title: true } } } },
      },
      orderBy: { createdAt: "asc" },
      take: 50,
    });
    // Carry count: one more than the previous agenda's count for the same decision (a numeric field, not prose).
    const previous = ctx.previousOccurrence ? readAgendaSnapshot(ctx.previousOccurrence.agenda) : null;
    const carried = new Map<string, number>();
    for (const s of previous?.sections ?? []) {
      for (const i of s.items) {
        if (i.refType !== "decision") continue;
        carried.set(i.refId, (i.carryCount ?? 0) + 1);
      }
    }
    return decisions.map<AgendaItem>((d, index) => {
      const label = formatDecisionLabel(d.number);
      const times = carried.get(d.id) ?? 0;
      const parts = [label, d.status === "OPEN" ? "open question" : "proposed", d.owner?.name ? `owner ${d.owner.name}` : null, times > 0 ? `carried ${times} time${times === 1 ? "" : "s"}` : null];
      return {
        id: `${section.key}:decision:${d.id}`,
        sectionKey: section.key,
        title: d.statement,
        refType: "decision",
        refId: d.id,
        carryCount: times,
        goalId: d.keyResult?.goalId ?? d.goal?.id ?? null,
        goalTitle: d.keyResult?.goal.title ?? d.goal?.title ?? null,
        keyResultId: d.keyResult?.id ?? null,
        keyResultTitle: d.keyResult?.title ?? null,
        order: index,
        detail: parts.filter(Boolean).join(" · "),
        href: `${ctx.workspacePath}/decisions/d/${label}`,
      };
    });
  },
};
