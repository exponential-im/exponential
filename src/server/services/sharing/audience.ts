/**
 * The audience headline of a Share list (ADR-0092): how many people can see
 * an item, and the first few of them. One implementation for every shareable
 * resource; each resource supplies its viewers from its own resolver
 * (`listKnowledgePageViewers`, `listTranscriptionViewers`).
 */

import type { PrismaClient } from "@prisma/client";

import type { SharedViewer } from "~/server/services/access";

/** Most people an audience returns by name; the rest are only counted. */
export const AUDIENCE_PEOPLE_LIMIT = 50;

export interface AudiencePeople {
  /** Everyone who can see the item, named or not. */
  total: number;
  people: { id: string; name: string | null; image: string | null }[];
  /** Whether someone on the list gets in only as a workspace owner or admin. */
  includesAdminEscapeHatch: boolean;
}

/**
 * Count the viewers and hydrate the ones the avatar row shows. Pass
 * `namesVisible: false` for a caller outside the item's workspace: an item in
 * a public project is viewable by every signed-in user, who must not get a
 * directory of the workspace from it.
 */
export async function describeAudience(
  db: PrismaClient,
  viewers: SharedViewer[],
  { namesVisible }: { namesVisible: boolean },
): Promise<AudiencePeople> {
  const people = namesVisible
    ? await db.user.findMany({
        where: { id: { in: viewers.map((v) => v.userId) } },
        select: { id: true, name: true, image: true },
        orderBy: { name: "asc" },
        take: AUDIENCE_PEOPLE_LIMIT,
      })
    : [];
  return {
    total: viewers.length,
    people,
    includesAdminEscapeHatch: viewers.some((v) => v.viaAdminEscapeHatch),
  };
}
