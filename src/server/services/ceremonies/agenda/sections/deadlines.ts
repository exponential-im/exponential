/**
 * `deadlines`: what falls due between now and the ceremony's next meeting,
 * in the projects in its scope — so the room sees this week's dates before
 * they become next week's overdue ones.
 *
 * - ACTIVE actions in those projects whose due date lands in the window.
 * - The projects' own end dates and review dates in the window.
 *
 * The window runs from generation (`ctx.now`) to the next occurrence that is
 * not skipped; when none is on the calendar yet, to a week after this one.
 * Overdue work is not repeated here: the project cards and Blockers carry it.
 *
 * Scope is the projects the ACTIVE `linked_projects` section covers
 * (`linkedProjectsWhere`): linked projects, the product's, the team's. A
 * ceremony scoped to nothing lists nothing, as there.
 */
import { toPlainText } from "~/lib/content/plainText";
import { driProjectPath } from "~/server/services/projects/driProjects";
import type { AgendaItem, SectionContext, SectionModule } from "../types";
import { linkedProjectsWhere } from "./linked_projects";

const DAY_MS = 24 * 60 * 60 * 1000;
/** When no later occurrence exists, the window ends this long after this one. */
const FALLBACK_WINDOW_MS = 7 * DAY_MS;
const MAX_ACTIONS = 40;

const dayFmt: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short" };

/** The start of the next occurrence that will happen, or a week after this one. */
export async function nextMeetingStart(ctx: Pick<SectionContext, "db" | "ceremony" | "occurrence">): Promise<Date> {
  const next = await ctx.db.ceremonyOccurrence.findFirst({
    where: { ceremonyId: ctx.ceremony.id, scheduledStart: { gt: ctx.occurrence.scheduledStart }, status: { not: "SKIPPED" } },
    orderBy: { scheduledStart: "asc" },
    select: { scheduledStart: true },
  });
  return next?.scheduledStart ?? new Date(ctx.occurrence.scheduledStart.getTime() + FALLBACK_WINDOW_MS);
}

interface Deadline {
  at: Date;
  item: Omit<AgendaItem, "order">;
}

export const deadlinesSection: SectionModule = {
  type: "deadlines",
  emptyReason: "Nothing falls due before the next meeting",
  async run(ctx, section) {
    const projectWhere = linkedProjectsWhere(ctx.ceremony, ctx.projectIds);
    if (!projectWhere) return [];
    const from = ctx.now;
    const until = await nextMeetingStart(ctx);
    if (until <= from) return [];
    const window = { gte: from, lt: until };
    const tz = ctx.ceremony.timezone || "UTC";
    const day = (d: Date) => d.toLocaleDateString("en-GB", { ...dayFmt, timeZone: tz });

    const [actions, projects] = await Promise.all([
      ctx.db.action.findMany({
        where: { status: "ACTIVE", dueDate: window, project: { AND: [projectWhere, { status: "ACTIVE" }] } },
        select: {
          id: true,
          name: true,
          dueDate: true,
          project: { select: { id: true, name: true, goals: { select: { id: true, title: true }, take: 1 } } },
          assignees: { select: { user: { select: { name: true } } } },
        },
        orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }],
        take: MAX_ACTIONS,
      }),
      ctx.db.project.findMany({
        // AND, not a spread: the scope is itself an OR.
        where: { AND: [projectWhere, { status: "ACTIVE" }, { OR: [{ endDate: window }, { reviewDate: window }] }] },
        select: {
          id: true,
          name: true,
          slug: true,
          endDate: true,
          reviewDate: true,
          workspace: { select: { slug: true } },
          dri: { select: { name: true } },
          goals: { select: { id: true, title: true }, take: 1 },
        },
      }),
    ]);

    const deadlines: Deadline[] = [];
    for (const a of actions ?? []) {
      if (!a.dueDate) continue;
      const owners = a.assignees.map((x) => x.user.name).filter((n): n is string => Boolean(n));
      const goal = a.project?.goals[0] ?? null;
      deadlines.push({
        at: a.dueDate,
        item: {
          id: `${section.key}:action:${a.id}`,
          sectionKey: section.key,
          title: toPlainText(a.name) || a.name,
          refType: "action",
          refId: a.id,
          goalId: goal?.id ?? null,
          goalTitle: goal?.title ?? null,
          detail: [`due ${day(a.dueDate)}`, a.project?.name ?? null, owners.length ? owners.join(", ") : "unassigned"].filter(Boolean).join(" · "),
          owner: owners.length ? owners.join(", ") : null,
          href: `${ctx.workspacePath}/actions/${a.id}`,
        },
      });
    }
    for (const p of projects ?? []) {
      const goal = p.goals[0] ?? null;
      const href = driProjectPath({ id: p.id, slug: p.slug, workspaceSlug: p.workspace?.slug ?? null });
      const dri = p.dri?.name?.trim() ? p.dri.name.trim() : null;
      const dates: Array<{ kind: "end" | "review"; at: Date }> = [];
      if (p.endDate && p.endDate >= from && p.endDate < until) dates.push({ kind: "end", at: p.endDate });
      if (p.reviewDate && p.reviewDate >= from && p.reviewDate < until) dates.push({ kind: "review", at: p.reviewDate });
      for (const d of dates) {
        deadlines.push({
          at: d.at,
          item: {
            // One item per project and kind, so an end date and a review in the same week both show.
            id: `${section.key}:project:${p.id}:${d.kind}`,
            sectionKey: section.key,
            title: d.kind === "end" ? `${p.name} ends` : `${p.name} review`,
            refType: "project",
            refId: p.id,
            goalId: goal?.id ?? null,
            goalTitle: goal?.title ?? null,
            detail: [`${d.kind === "end" ? "ends" : "review"} ${day(d.at)}`, dri ? `DRI ${dri}` : "no DRI"].join(" · "),
            owner: dri,
            href,
          },
        });
      }
    }

    deadlines.sort((a, b) => a.at.getTime() - b.at.getTime());
    return deadlines.map((d, order) => ({ ...d.item, order }));
  },
};
