/**
 * The one sharing model for Pages and Meetings (ADR-0092). Pure rules: each
 * resolver fills a `SharedAccess` and asks these functions.
 */

import { describe, it, expect } from "vitest";

import {
  canChangeSharedGrant,
  canEditShared,
  canGrantSharedRole,
  canManageSharedAccess,
  canShareShared,
  canViewShared,
  isGrantRole,
  type SharedAccess,
} from "../grantRules";

const access = (overrides: Partial<SharedAccess> = {}): SharedAccess => ({
  isOwner: false,
  isInviteOnly: false,
  inviteRole: null,
  inheritedView: false,
  inheritedEdit: false,
  ...overrides,
});

describe("grant rules (ADR-0092)", () => {
  it("the owner views, edits, shares and manages in every mode", () => {
    for (const isInviteOnly of [false, true]) {
      const owner = access({ isOwner: true, isInviteOnly });
      expect(canViewShared(owner)).toBe(true);
      expect(canEditShared(owner)).toBe(true);
      expect(canShareShared(owner)).toBe(true);
      expect(canManageSharedAccess(owner)).toBe(true);
    }
  });

  it("placement admits while the item is not restricted", () => {
    expect(canViewShared(access({ inheritedView: true }))).toBe(true);
    expect(canEditShared(access({ inheritedView: true }))).toBe(false);
    expect(canEditShared(access({ inheritedView: true, inheritedEdit: true }))).toBe(true);
  });

  it("restricting drops placement: only the owner and grant holders get in", () => {
    const placed = access({ isInviteOnly: true, inheritedView: true, inheritedEdit: true });
    expect(canViewShared(placed)).toBe(false);
    expect(canEditShared(placed)).toBe(false);
    expect(canViewShared({ ...placed, inviteRole: "viewer" })).toBe(true);
    expect(canEditShared({ ...placed, inviteRole: "viewer" })).toBe(false);
    expect(canEditShared({ ...placed, inviteRole: "editor" })).toBe(true);
  });

  it("a grant adds to placement; the higher level wins", () => {
    // Viewer by placement, editor by grant.
    expect(canEditShared(access({ inheritedView: true, inviteRole: "editor" }))).toBe(true);
    // Editor by placement, viewer by grant.
    expect(
      canEditShared(access({ inheritedView: true, inheritedEdit: true, inviteRole: "viewer" })),
    ).toBe(true);
    // No placement at all: the grant alone admits.
    expect(canViewShared(access({ inviteRole: "viewer" }))).toBe(true);
  });

  it("anyone who can edit may share; only the owner manages", () => {
    const editor = access({ inviteRole: "editor" });
    expect(canShareShared(editor)).toBe(true);
    expect(canManageSharedAccess(editor)).toBe(false);
    expect(canShareShared(access({ inviteRole: "viewer" }))).toBe(false);
  });

  it("only the owner makes a workspace Viewer an editor", () => {
    const editor = access({ inviteRole: "editor" });
    expect(canGrantSharedRole(editor, "viewer", "viewer")).toBe(true);
    expect(canGrantSharedRole(editor, "editor", "member")).toBe(true);
    expect(canGrantSharedRole(editor, "editor", "viewer")).toBe(false);
    expect(canGrantSharedRole(access({ isOwner: true }), "editor", "viewer")).toBe(true);
    // Someone who cannot share grants nothing.
    expect(canGrantSharedRole(access({ inviteRole: "viewer" }), "viewer", "member")).toBe(false);
  });

  it("a non-owner changes only the grants they added", () => {
    const editor = access({ inviteRole: "editor" });
    expect(canChangeSharedGrant(editor, "me", { invitedById: "me" })).toBe(true);
    expect(canChangeSharedGrant(editor, "me", { invitedById: "someone-else" })).toBe(false);
    expect(canChangeSharedGrant(editor, "me", { invitedById: null })).toBe(false);
    expect(canChangeSharedGrant(access({ isOwner: true }), "me", { invitedById: "x" })).toBe(true);
    expect(
      canChangeSharedGrant(access({ inviteRole: "viewer" }), "me", { invitedById: "me" }),
    ).toBe(false);
  });

  it("knows the two grant roles", () => {
    expect(isGrantRole("viewer")).toBe(true);
    expect(isGrantRole("editor")).toBe(true);
    expect(isGrantRole("owner")).toBe(false);
  });
});
