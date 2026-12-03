/**
 * Who sees the pages a ceremony makes for its occurrences: the notes canvas
 * (`CeremonyOccurrence.notesPageId`) and the pre-read (`agenda.preReadPageId`).
 *
 * By default they follow their placement like any page (ADR-0033): the
 * ceremony's one project, or the workspace. A ceremony that is
 * **private to participants** (`Ceremony.privateToParticipants`, ADR-0069
 * amendment of 2026-12-03) makes them invite-only instead, with an editor
 * grant for every participant and the owner. Nobody else gets in — not
 * project members, not workspace admins.
 *
 * The access rule itself stays in the page resolver
 * (`services/access/resolvers/knowledgePageResolver.ts`); this module only
 * sets the page flag and the grants the resolver reads.
 */
import type { PrismaClient } from "@prisma/client";
import { readAgendaSnapshot } from "./agenda/types";
import { resolveParticipantUserIds } from "./participants";

/** An editor grant: participants write in the notes canvas during the meeting. */
export const PARTICIPANT_PAGE_ROLE = "editor";

/** The people a private ceremony's pages are shared with: participants and the owner. */
export function privatePageAudience(ownerId: string, participantUserIds: string[]): string[] {
  return Array.from(new Set([ownerId, ...participantUserIds]));
}

/**
 * The `knowledgePage.create` data that makes a new page private to
 * `audience`. The page's creator owns it and needs no grant.
 */
export function privatePageCreateData(audience: string[], createdById: string, invitedById: string | null) {
  return {
    isInviteOnly: true,
    members: {
      create: audience
        .filter((userId) => userId !== createdById)
        .map((userId) => ({ userId, role: PARTICIPANT_PAGE_ROLE, invitedById })),
    },
  };
}

export interface CeremonyPrivacyScope {
  id: string;
  ownerId: string;
  teamId: string | null;
  privateToParticipants: boolean;
  participants?: { userId: string }[];
}

/** The audience of a private ceremony, or null when its pages follow their placement. */
export async function resolvePrivatePageAudience(
  db: PrismaClient,
  ceremony: CeremonyPrivacyScope,
): Promise<string[] | null> {
  if (!ceremony.privateToParticipants) return null;
  return privatePageAudience(ceremony.ownerId, await resolveParticipantUserIds(db, ceremony));
}

/** The notes and pre-read page ids of a ceremony's occurrences (all, or the ones given). */
export async function listCeremonyPageIds(
  db: PrismaClient,
  ceremonyId: string,
  occurrenceIds?: string[],
): Promise<string[]> {
  const occurrences = await db.ceremonyOccurrence.findMany({
    where: { ceremonyId, ...(occurrenceIds ? { id: { in: occurrenceIds } } : {}) },
    select: { notesPageId: true, agenda: true },
  });
  const ids = new Set<string>();
  for (const occurrence of occurrences) {
    if (occurrence.notesPageId) ids.add(occurrence.notesPageId);
    const preReadPageId = readAgendaSnapshot(occurrence.agenda)?.preReadPageId;
    if (preReadPageId) ids.add(preReadPageId);
  }
  return Array.from(ids);
}

export interface ApplyCeremonyPageAccessOptions {
  /** Only these occurrences' pages; all of the ceremony's when absent. */
  occurrenceIds?: string[];
  /**
   * People who just left the audience (removed as participant, left the
   * team, no longer owner). Their grants on the ceremony's pages are removed;
   * anyone still in the audience keeps theirs.
   */
  revokeUserIds?: string[];
  /** Recorded as `invitedById` on the grants this call adds. */
  actorUserId?: string | null;
}

export interface ApplyCeremonyPageAccessResult {
  pageCount: number;
  isPrivate: boolean;
}

/**
 * Bring the ceremony's pages in line with its setting. Idempotent.
 *
 * - Private: every page is invite-only, and every participant and the owner
 *   holds a grant (an existing grant is kept as it is). `revokeUserIds` who
 *   are no longer in the audience lose theirs.
 * - Not private: the pages go back to following their placement. Grants are
 *   left alone; they only ever add access (ADR-0080).
 */
export async function applyCeremonyPageAccess(
  db: PrismaClient,
  ceremonyId: string,
  opts: ApplyCeremonyPageAccessOptions = {},
): Promise<ApplyCeremonyPageAccessResult> {
  const ceremony = await db.ceremony.findUnique({
    where: { id: ceremonyId },
    select: {
      id: true,
      ownerId: true,
      teamId: true,
      privateToParticipants: true,
      participants: { select: { userId: true } },
    },
  });
  if (!ceremony) return { pageCount: 0, isPrivate: false };

  const candidateIds = await listCeremonyPageIds(db, ceremonyId, opts.occurrenceIds);
  if (candidateIds.length === 0) return { pageCount: 0, isPrivate: ceremony.privateToParticipants };
  // A pre-read id on an agenda can outlive its page; only touch pages that exist.
  const pages = await db.knowledgePage.findMany({
    where: { id: { in: candidateIds } },
    select: { id: true, createdById: true },
  });
  const pageIds = pages.map((p) => p.id);
  if (pageIds.length === 0) return { pageCount: 0, isPrivate: ceremony.privateToParticipants };

  const audience = await resolvePrivatePageAudience(db, ceremony);
  if (!audience) {
    await db.knowledgePage.updateMany({
      where: { id: { in: pageIds }, isInviteOnly: true },
      data: { isInviteOnly: false },
    });
    return { pageCount: pageIds.length, isPrivate: false };
  }

  const inAudience = new Set(audience);
  const revoke = (opts.revokeUserIds ?? []).filter((userId) => !inAudience.has(userId));
  await db.$transaction(async (tx) => {
    await tx.knowledgePage.updateMany({ where: { id: { in: pageIds } }, data: { isInviteOnly: true } });
    const grants = pages.flatMap((page) =>
      audience
        .filter((userId) => userId !== page.createdById)
        .map((userId) => ({
          pageId: page.id,
          userId,
          role: PARTICIPANT_PAGE_ROLE,
          invitedById: opts.actorUserId ?? null,
        })),
    );
    if (grants.length > 0) await tx.knowledgePageMember.createMany({ data: grants, skipDuplicates: true });
    if (revoke.length > 0) {
      await tx.knowledgePageMember.deleteMany({ where: { pageId: { in: pageIds }, userId: { in: revoke } } });
    }
  });
  return { pageCount: pageIds.length, isPrivate: true };
}

export interface CeremonyAudienceState {
  privateToParticipants: boolean;
  ownerId: string;
  teamId: string | null;
  participantUserIds: string[];
}

/**
 * Whether an edit changes who can read a private ceremony's pages: switching
 * the setting either way, or — while it is on — changing the owner, the team
 * or the participants. Only the ceremony owner may make such an edit; a
 * workspace admin is not an exception (ADR-0069: "private" means private).
 */
export function changesPrivateAudience(before: CeremonyAudienceState, after: CeremonyAudienceState): boolean {
  if (before.privateToParticipants !== after.privateToParticipants) return true;
  if (!before.privateToParticipants) return false;
  if (before.ownerId !== after.ownerId || before.teamId !== after.teamId) return true;
  const a = new Set(before.participantUserIds);
  const b = new Set(after.participantUserIds);
  return a.size !== b.size || [...a].some((id) => !b.has(id));
}

export const PRIVATE_AUDIENCE_OWNER_ONLY =
  "Only the ceremony owner can change who sees a private ceremony's pages";
