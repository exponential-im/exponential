import { PILLAR_CATEGORY } from "~/types/tag";

type TagLike = { category: string | null; archivedAt?: Date | string | null };

/**
 * True when a ticket carries no Pillar while its workspace has active Pillars
 * (#1007). A workspace without Pillars never warns. The server makes the same
 * check for the create response (`ticketLabelWarnings`).
 */
export function isMissingPillar(
  workspaceTags: readonly TagLike[],
  ticketTags: readonly TagLike[],
): boolean {
  const workspaceHasPillars = workspaceTags.some(
    (t) => t.category === PILLAR_CATEGORY && !t.archivedAt,
  );
  if (!workspaceHasPillars) return false;
  return !ticketTags.some((t) => t.category === PILLAR_CATEGORY);
}
