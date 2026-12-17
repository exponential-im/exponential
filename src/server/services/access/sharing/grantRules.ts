/**
 * Grant rules — the one sharing model for content a person owns (ADR-0092).
 *
 * A Page and a Meeting are shared the same way, so the rules live here once
 * and each resolver (`knowledgePageResolver`, `transcriptionResolver`) only
 * says what its **placement** allows:
 *
 * - **Placement** is the audience the item inherits from where it sits: its
 *   project, or its workspace when it has none (a Meeting adds attendance).
 *   Each resolver computes that as two booleans, `inheritedView` and
 *   `inheritedEdit`.
 * - A **grant** names one workspace member and a role (*viewer* or *editor*).
 *   It counts in every mode and adds to placement; with both, the higher
 *   level wins. It counts only while its holder belongs to the workspace.
 * - **Restricted** (`isInviteOnly`) drops placement: only the owner and the
 *   grant holders get in. There is no workspace-admin escape hatch.
 * - Anyone who can edit may share. A non-owner changes or removes only the
 *   grants they added, and may not make a workspace Viewer an editor. Only
 *   the owner restricts the item or changes other people's grants.
 *
 * Every function here is pure. A new shareable resource adds a grant table, a
 * boolean, and a resolver that fills {@link SharedAccess}; it must not restate
 * these rules.
 */

import type { WorkspaceRole } from "../types";

/** A grant holder's role on a shared item. */
export type GrantRole = "viewer" | "editor";

export const GRANT_ROLES = ["viewer", "editor"] as const satisfies readonly GrantRole[];

export function isGrantRole(role: string): role is GrantRole {
  return role === "viewer" || role === "editor";
}

/** What the grant rules need to know about one caller and one item. */
export interface SharedAccess {
  isOwner: boolean;
  /** Restricted: placement grants nothing. */
  isInviteOnly: boolean;
  /**
   * The caller's grant role — null when they hold no grant, or no longer
   * belong to the item's workspace.
   */
  inviteRole: GrantRole | null;
  /** May view through placement alone. Ignored while restricted. */
  inheritedView: boolean;
  /** May edit through placement alone. Ignored while restricted. */
  inheritedEdit: boolean;
}

export function canViewShared(access: SharedAccess): boolean {
  if (access.isOwner) return true;
  // A grant admits in every mode.
  if (access.inviteRole !== null) return true;
  // Restricted: the grant is the only way in.
  if (access.isInviteOnly) return false;
  return access.inheritedView;
}

export function canEditShared(access: SharedAccess): boolean {
  if (access.isOwner) return true;
  if (access.inviteRole === "editor") return true;
  if (access.isInviteOnly) return false;
  return access.inheritedEdit;
}

/** Who may add people: anyone who can edit. */
export function canShareShared(access: SharedAccess): boolean {
  return canEditShared(access);
}

/**
 * Who may restrict the item (turn invite-only on or off) and change grants
 * someone else added: the owner alone, so an editor can never widen an item
 * beyond the owner's choice or undo another person's sharing.
 */
export function canManageSharedAccess(access: Pick<SharedAccess, "isOwner">): boolean {
  return access.isOwner;
}

/**
 * May the caller give a person `role`? A sharer may grant at or below their
 * own level, except that only the owner may make someone whose workspace role
 * is Viewer (a read-only role) an editor — otherwise any editor could undo
 * the workspace's choice. `granteeWorkspaceRole` is null when not a member.
 */
export function canGrantSharedRole(
  access: SharedAccess,
  role: GrantRole,
  granteeWorkspaceRole: WorkspaceRole | null,
): boolean {
  if (canManageSharedAccess(access)) return true;
  if (!canShareShared(access)) return false;
  return !(role === "editor" && granteeWorkspaceRole === "viewer");
}

/**
 * May the caller change or remove an existing grant? The owner may change
 * any; another sharer only the grants they added.
 */
export function canChangeSharedGrant(
  access: SharedAccess,
  callerId: string,
  grant: { invitedById: string | null },
): boolean {
  if (canManageSharedAccess(access)) return true;
  return canShareShared(access) && grant.invitedById === callerId;
}
