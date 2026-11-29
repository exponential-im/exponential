/**
 * Quick add always lands in a workspace (D-0103): the resolution order as a
 * table, plus the reads `resolveActionWorkspace` makes only when it must.
 */
import { describe, it, expect } from "vitest";
import { pickActionWorkspace, type ActionWorkspaceCandidates } from "../resolveActionWorkspace";

const none: ActionWorkspaceCandidates = {
  hasProject: false,
  projectWorkspaceId: null,
  requestedWorkspaceId: null,
  writableDefaultWorkspaceId: null,
  personalWorkspaceId: null,
};

describe("pickActionWorkspace", () => {
  it.each<{ name: string; c: Partial<ActionWorkspaceCandidates>; expected: [string | null, string] }>([
    {
      name: "the project's workspace beats everything",
      c: { hasProject: true, projectWorkspaceId: "proj", requestedWorkspaceId: "req", writableDefaultWorkspaceId: "def", personalWorkspaceId: "per" },
      expected: ["proj", "project"],
    },
    {
      name: "the requested workspace beats the default and personal",
      c: { requestedWorkspaceId: "req", writableDefaultWorkspaceId: "def", personalWorkspaceId: "per" },
      expected: ["req", "requested"],
    },
    {
      name: "with nothing named, the default workspace",
      c: { writableDefaultWorkspaceId: "def", personalWorkspaceId: "per" },
      expected: ["def", "default"],
    },
    {
      name: "with no writable default, the Personal workspace",
      c: { personalWorkspaceId: "per" },
      expected: ["per", "personal"],
    },
    {
      name: "a personal project with a requested workspace files there",
      c: { hasProject: true, requestedWorkspaceId: "req", writableDefaultWorkspaceId: "def", personalWorkspaceId: "per" },
      expected: ["req", "requested"],
    },
    {
      name: "a personal project never files into the default workspace, only Personal",
      c: { hasProject: true, writableDefaultWorkspaceId: "def", personalWorkspaceId: "per" },
      expected: ["per", "personal"],
    },
    {
      name: "a user with no workspace at all gets none",
      c: {},
      expected: [null, "none"],
    },
  ])("$name", ({ c, expected }) => {
    const picked = pickActionWorkspace({ ...none, ...c });
    expect([picked.workspaceId, picked.source]).toEqual(expected);
  });
});
