/**
 * Which projects an agenda covers when they were not linked by hand.
 *
 * A ceremony is linked to projects (`CeremonyProject`), a product or a team.
 * A workspace-level ceremony (no product, no team) can also be scoped by
 * rule (`Ceremony.includeActiveProjects`): the workspace's ACTIVE,
 * unrestricted projects that are HIGH priority, end within 30 days (or have
 * already ended), or moved in the last 14 days. Linking by hand alone missed
 * the most urgent project of Syntrofi's Leadership Weekly on 2026-12-10,
 * because nobody had linked it yet.
 *
 * The rule never widens a ceremony that has a product or a team: those list
 * their own projects, and a rule over the whole workspace would present other
 * rooms' projects as theirs (the same "fail closed" as `linked_projects`).
 *
 * The rule only adds projects; `generateAgenda` puts their ids on the section
 * context as `ruleProjectIds`, and the sections that cover "the projects in
 * scope" read `scopeProjectIds(ctx)`. Restricted projects are left out of the
 * rule because every workspace member reads the agenda; one linked by hand
 * still shows, as before.
 */
import type { Ceremony, Prisma, PrismaClient } from "@prisma/client";
import type { SectionContext } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A project ending within this many days of the meeting is in scope. */
export const RULE_END_WITHIN_DAYS = 30;
/** A project with activity or an update in this many days before the meeting is in scope. */
export const RULE_ACTIVE_WITHIN_DAYS = 14;
/** Project priorities that put a project in scope on their own. */
export const RULE_PRIORITIES = ["HIGH"] as const;
/**
 * A bound on the rule's query, far above what an agenda shows (the Projects
 * section lists 25, most urgent first). Newest first, so if it is ever hit
 * the project nobody has linked yet is the one kept.
 */
const MAX_RULE_PROJECTS = 200;

type RuleCeremony = Pick<Ceremony, "workspaceId" | "productId" | "teamId" | "includeActiveProjects">;

/** Prisma filter for the projects the rule adds, or null when the ceremony does not use it. */
export function ruleScopedProjectsWhere(ceremony: RuleCeremony, at: Date): Prisma.ProjectWhereInput | null {
  if (!ceremony.includeActiveProjects) return null;
  if (ceremony.productId || ceremony.teamId) return null;
  const endBy = new Date(at.getTime() + RULE_END_WITHIN_DAYS * DAY_MS);
  const since = new Date(at.getTime() - RULE_ACTIVE_WITHIN_DAYS * DAY_MS);
  return {
    workspaceId: ceremony.workspaceId,
    status: "ACTIVE",
    AND: [
      { OR: [{ isRestricted: false }, { isPublic: true }] },
      {
        OR: [
          { priority: { in: [...RULE_PRIORITIES] } },
          { endDate: { lte: endBy } },
          { activities: { some: { changedAt: { gte: since } } } },
          { updates: { some: { createdAt: { gte: since } } } },
        ],
      },
    ],
  };
}

/** Ids of the projects the rule adds for this ceremony at `at` (the meeting's start). */
export async function loadRuleScopedProjectIds(db: PrismaClient, ceremony: RuleCeremony, at: Date): Promise<string[]> {
  const where = ruleScopedProjectsWhere(ceremony, at);
  if (!where) return [];
  const rows = await db.project.findMany({ where, select: { id: true }, orderBy: { createdAt: "desc" }, take: MAX_RULE_PROJECTS });
  return (rows ?? []).map((r) => r.id);
}

/** The projects linked by hand plus the ones the rule added, without duplicates. */
export function scopeProjectIds(ctx: Pick<SectionContext, "projectIds" | "ruleProjectIds">): string[] {
  if (!ctx.ruleProjectIds?.length) return ctx.projectIds;
  return [...new Set([...ctx.projectIds, ...ctx.ruleProjectIds])];
}
