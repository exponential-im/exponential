/**
 * Unit tests for giving one workspace to several of an owner's agents
 * (`grantAgentsWorkspace`) and for the options Invite Member and workspace
 * creation show (`toAgentWorkspaceOptions`). Same delegation invariant as
 * Settings → Agents (ADR-0049).
 *
 * Uses `vitest-mock-extended`'s `mockDeep<PrismaClient>()` — no real DB, ever
 * (see CLAUDE.md "Test database safety").
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import {
  grantAgentsWorkspace,
  grantVerifiedAgentsWorkspace,
  toAgentWorkspaceOptions,
} from "../externalAgentAccess";

const db = mockDeep<PrismaClient>();

const OWNER_ID = "owner-1";

beforeEach(() => {
  mockReset(db);
  db.$transaction.mockResolvedValue([] as never);
});

describe("grantAgentsWorkspace", () => {
  it("grants every owned agent the workspace at role member, in one transaction", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { id: "agent-1", name: "Claude Code", shadowUserId: "shadow-1" },
      { id: "agent-2", name: "Hermes", shadowUserId: "shadow-2" },
    ] as never);
    db.workspaceUser.findMany.mockResolvedValue([
      { userId: OWNER_ID, workspaceId: "ws-new", role: "owner" },
    ] as never);

    const granted = await grantAgentsWorkspace(db, OWNER_ID, ["agent-1", "agent-2"], "ws-new");

    expect(granted).toEqual([
      { id: "agent-1", name: "Claude Code" },
      { id: "agent-2", name: "Hermes" },
    ]);
    // Only the caller's own agents are looked up.
    expect(db.externalAgent.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["agent-1", "agent-2"] }, ownerId: OWNER_ID },
      select: { id: true, name: true, shadowUserId: true },
    });
    for (const shadowUserId of ["shadow-1", "shadow-2"]) {
      expect(db.workspaceUser.upsert).toHaveBeenCalledWith({
        where: { userId_workspaceId: { userId: shadowUserId, workspaceId: "ws-new" } },
        create: { userId: shadowUserId, workspaceId: "ws-new", role: "member" },
        update: { role: "member" },
      });
    }
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("refuses an agent the caller does not own, before reading or writing memberships", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { id: "agent-1", name: "Claude Code", shadowUserId: "shadow-1" },
    ] as never);

    await expect(
      grantAgentsWorkspace(db, OWNER_ID, ["agent-1", "someone-elses"], "ws-1"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(db.workspaceUser.findMany).not.toHaveBeenCalled();
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses when the owner is only a viewer there, and writes nothing", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { id: "agent-1", name: "Claude Code", shadowUserId: "shadow-1" },
    ] as never);
    db.workspaceUser.findMany.mockResolvedValue([
      { userId: OWNER_ID, workspaceId: "ws-1", role: "viewer" },
    ] as never);
    db.workspace.findMany.mockResolvedValue([{ name: "Website" }] as never);

    await expect(grantAgentsWorkspace(db, OWNER_ID, ["agent-1"], "ws-1")).rejects.toThrow(
      /Website/,
    );

    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("deduplicates agent ids and does nothing for an empty list", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { id: "agent-1", name: "Claude Code", shadowUserId: "shadow-1" },
    ] as never);
    db.workspaceUser.findMany.mockResolvedValue([
      { userId: OWNER_ID, workspaceId: "ws-1", role: "member" },
    ] as never);

    await expect(
      grantAgentsWorkspace(db, OWNER_ID, ["agent-1", "agent-1"], "ws-1"),
    ).resolves.toHaveLength(1);
    expect(db.workspaceUser.upsert).toHaveBeenCalledTimes(1);

    mockReset(db);
    await expect(grantAgentsWorkspace(db, OWNER_ID, [], "ws-1")).resolves.toEqual([]);
    expect(db.externalAgent.findMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe("grantVerifiedAgentsWorkspace", () => {
  it("runs the delegation check and member grant on the transaction client it is given", async () => {
    const tx = mockDeep<PrismaClient>();
    tx.workspaceUser.findMany.mockResolvedValue([
      { userId: OWNER_ID, workspaceId: "ws-new", role: "owner" },
    ] as never);

    await grantVerifiedAgentsWorkspace(tx, OWNER_ID, [{ shadowUserId: "shadow-1" }], "ws-new");

    expect(tx.workspaceUser.upsert).toHaveBeenCalledWith({
      where: { userId_workspaceId: { userId: "shadow-1", workspaceId: "ws-new" } },
      create: { userId: "shadow-1", workspaceId: "ws-new", role: "member" },
      update: { role: "member" },
    });
    expect(db.workspaceUser.upsert).not.toHaveBeenCalled();
  });

  it("refuses a workspace the owner cannot delegate, writing nothing", async () => {
    const tx = mockDeep<PrismaClient>();
    tx.workspaceUser.findMany.mockResolvedValue([] as never);
    tx.workspace.findMany.mockResolvedValue([{ name: "Elsewhere" }] as never);

    await expect(
      grantVerifiedAgentsWorkspace(tx, OWNER_ID, [{ shadowUserId: "shadow-1" }], "ws-x"),
    ).rejects.toThrow(/Elsewhere/);
    expect(tx.workspaceUser.upsert).not.toHaveBeenCalled();
  });

  it("does nothing for no agents", async () => {
    const tx = mockDeep<PrismaClient>();
    await grantVerifiedAgentsWorkspace(tx, OWNER_ID, [], "ws-new");
    expect(tx.workspaceUser.findMany).not.toHaveBeenCalled();
  });
});

describe("toAgentWorkspaceOptions", () => {
  const owner = [
    { workspaceId: "ws-1", role: "owner" },
    { workspaceId: "ws-2", role: "member" },
    { workspaceId: "ws-3", role: "admin" },
    { workspaceId: "ws-4", role: "member" },
    // Not delegable: does not count towards "most".
    { workspaceId: "ws-viewer", role: "viewer" },
  ];

  function agent(id: string, workspaceIds: string[], isAssistant = false) {
    return { id, name: id, image: null, isAssistant, workspaceIds };
  }

  it("marks the agents in more than half of the owner's delegable workspaces", () => {
    const options = toAgentWorkspaceOptions(
      [
        agent("everywhere", ["ws-1", "ws-2", "ws-3", "ws-4"]),
        agent("three", ["ws-1", "ws-2", "ws-3"]),
        agent("half", ["ws-1", "ws-2"]),
        agent("corner", ["ws-1"]),
        agent("none", []),
      ],
      owner,
    );

    expect(options.filter((o) => o.inMostWorkspaces).map((o) => o.id)).toEqual([
      "everywhere",
      "three",
    ]);
  });

  it("ignores workspaces the owner cannot delegate when counting", () => {
    // In the viewer workspace and one of four delegable ones: not "most".
    const [option] = toAgentWorkspaceOptions([agent("a", ["ws-viewer", "ws-1"])], owner);
    expect(option!.inMostWorkspaces).toBe(false);
  });

  it("suggests nothing when the owner has no delegable workspace", () => {
    const [option] = toAgentWorkspaceOptions(
      [agent("a", ["ws-viewer"])],
      [{ workspaceId: "ws-viewer", role: "viewer" }],
    );
    expect(option!.inMostWorkspaces).toBe(false);
  });

  it("says whether each agent is already in the workspace asked about", () => {
    const options = toAgentWorkspaceOptions(
      [agent("in", ["ws-2"]), agent("out", ["ws-1"], true)],
      owner,
      "ws-2",
    );
    expect(options).toEqual([
      expect.objectContaining({ id: "in", inWorkspace: true, isAssistant: false }),
      expect.objectContaining({ id: "out", inWorkspace: false, isAssistant: true }),
    ]);
  });
});
