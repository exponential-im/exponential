/**
 * Unit tests for the transcription (Meeting) access resolver — the single
 * source of truth for Meeting visibility (CONTEXT.md "Meeting visibility").
 *
 * Pure-function tests over the predicate helpers plus shape assertions on
 * the bulk WHERE builder. No DB.
 */

import { describe, it, expect } from "vitest";

import {
  canViewTranscription,
  canEditTranscription,
  buildTranscriptionAccessWhere,
  canManageTranscriptionAccess,
  canShareTranscription,
  type TranscriptionAccessInfo,
} from "../resolvers/transcriptionResolver";

function access(
  overrides: Partial<TranscriptionAccessInfo>,
): TranscriptionAccessInfo {
  return {
    isOwner: false,
    isInviteOnly: false,
    inviteRole: null,
    isParticipant: false,
    hasProject: false,
    hasProjectAccess: false,
    canEditProject: false,
    workspaceRole: null,
    isWorkspaceMember: false,
    ...overrides,
  };
}

describe("canViewTranscription", () => {
  it("owner can always view", () => {
    expect(canViewTranscription(access({ isOwner: true }))).toBe(true);
  });

  it("attendance trumps project restriction — participant views even without project access", () => {
    expect(
      canViewTranscription(
        access({ isParticipant: true, hasProject: true, hasProjectAccess: false }),
      ),
    ).toBe(true);
  });

  it("project access is authoritative for project-assigned sessions", () => {
    expect(
      canViewTranscription(access({ hasProject: true, hasProjectAccess: true })),
    ).toBe(true);
    // Workspace membership does NOT rescue a denied project path.
    expect(
      canViewTranscription(
        access({ hasProject: true, hasProjectAccess: false, workspaceRole: "member" }),
      ),
    ).toBe(false);
  });

  it("project-less sessions: any workspace role can view, including viewer", () => {
    expect(canViewTranscription(access({ workspaceRole: "viewer" }))).toBe(true);
    expect(canViewTranscription(access({ workspaceRole: "member" }))).toBe(true);
    expect(canViewTranscription(access({ workspaceRole: null }))).toBe(false);
  });
});

describe("canEditTranscription", () => {
  it("owner can always edit", () => {
    expect(canEditTranscription(access({ isOwner: true }))).toBe(true);
  });

  it("attendance never grants edit", () => {
    expect(canEditTranscription(access({ isParticipant: true }))).toBe(false);
    expect(
      canEditTranscription(
        access({ isParticipant: true, hasProject: true, hasProjectAccess: true }),
      ),
    ).toBe(false);
  });

  it("project-assigned sessions require project edit access", () => {
    expect(
      canEditTranscription(access({ hasProject: true, canEditProject: true })),
    ).toBe(true);
    expect(
      canEditTranscription(
        access({ hasProject: true, canEditProject: false, workspaceRole: "owner" }),
      ),
    ).toBe(false);
  });

  it("project-less sessions: workspace members can edit, viewers cannot", () => {
    expect(canEditTranscription(access({ workspaceRole: "member" }))).toBe(true);
    expect(canEditTranscription(access({ workspaceRole: "admin" }))).toBe(true);
    expect(canEditTranscription(access({ workspaceRole: "viewer" }))).toBe(false);
    expect(canEditTranscription(access({ workspaceRole: null }))).toBe(false);
  });
});

describe("grants and restriction (ADR-0092)", () => {
  it("a grant admits in every mode, on top of placement", () => {
    expect(canViewTranscription(access({ inviteRole: "viewer" }))).toBe(true);
    expect(
      canViewTranscription(
        access({ inviteRole: "viewer", hasProject: true, hasProjectAccess: false }),
      ),
    ).toBe(true);
    expect(canViewTranscription(access({ inviteRole: "viewer", isInviteOnly: true }))).toBe(true);
  });

  it("only an editor grant edits; a viewer grant never takes inherited edit away", () => {
    expect(canEditTranscription(access({ inviteRole: "viewer" }))).toBe(false);
    expect(canEditTranscription(access({ inviteRole: "editor" }))).toBe(true);
    expect(
      canEditTranscription(access({ inviteRole: "viewer", workspaceRole: "member" })),
    ).toBe(true);
  });

  it("a restricted meeting is closed to everyone but the owner and grant holders", () => {
    const restricted = access({ isInviteOnly: true });
    expect(canViewTranscription(restricted)).toBe(false);
    expect(canEditTranscription(restricted)).toBe(false);
    expect(canViewTranscription({ ...restricted, isOwner: true })).toBe(true);
    // Whatever a caller hands in, placement counts for nothing while restricted:
    // not attendance, not the project, not a workspace owner.
    expect(
      canViewTranscription(
        access({
          isInviteOnly: true,
          isParticipant: true,
          hasProject: true,
          hasProjectAccess: true,
          canEditProject: true,
          workspaceRole: "owner",
        }),
      ),
    ).toBe(false);
  });

  it("anyone who can edit may share; only the owner restricts", () => {
    expect(canShareTranscription(access({ workspaceRole: "member" }))).toBe(true);
    expect(canShareTranscription(access({ workspaceRole: "viewer" }))).toBe(false);
    expect(canManageTranscriptionAccess(access({ workspaceRole: "owner" }))).toBe(false);
    expect(canManageTranscriptionAccess(access({ isOwner: true }))).toBe(true);
  });
});

describe("buildTranscriptionAccessWhere", () => {
  const where = buildTranscriptionAccessWhere("u1");
  const topLevel = where.OR!;
  // Placement paths sit behind `isInviteOnly: false` (ADR-0092).
  const placement = topLevel.find((c) =>
    JSON.stringify(c).includes('"isInviteOnly":false'),
  ) as { AND: [unknown, { OR: Array<Record<string, unknown>> }] };
  const or = placement.AND[1].OR;

  it("grants the owner path", () => {
    expect(topLevel).toContainEqual({ userId: "u1" });
  });

  it("admits grant holders who still belong to the workspace, in every mode", () => {
    const grant = topLevel.find((c) => JSON.stringify(c).includes('"members":{"some":{"userId":"u1"}}'));
    expect(JSON.stringify(grant)).toContain('"workspace"');
    expect(JSON.stringify(grant)).not.toContain("isInviteOnly");
  });

  it("grants the participant (attendance) path unconditionally", () => {
    expect(or).toContainEqual({ participants: { some: { userId: "u1" } } });
  });

  it("scopes project-less sessions to workspace membership", () => {
    const projectless = or.find(
      (c) => Array.isArray((c as { AND?: unknown[] }).AND),
    ) as { AND: Array<Record<string, unknown>> };
    expect(projectless.AND).toContainEqual({ projectId: null });
  });

  it("delegates project-assigned sessions to the project access rule (restriction-aware)", () => {
    const projectClause = or.find(
      (c) => (c as { project?: unknown }).project,
    ) as { project: { OR: Array<Record<string, unknown>> } };
    // Restricted projects must only match via the owner/admin escape hatch.
    const restricted = projectClause.project.OR.find((c) =>
      JSON.stringify(c).includes('"isRestricted":true'),
    );
    expect(JSON.stringify(restricted)).toContain('"owner"');
    expect(JSON.stringify(restricted)).toContain('"admin"');
    expect(JSON.stringify(restricted)).not.toContain('"viewer"');
  });
});
