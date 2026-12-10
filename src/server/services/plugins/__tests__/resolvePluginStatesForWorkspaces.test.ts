import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PluginConfig, PrismaClient, WorkspaceUser } from "@prisma/client";
import { resolvePluginStatesForWorkspaces } from "../resolvePluginStates";

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const USER = "user-me";

type Row = Pick<PluginConfig, "workspaceId" | "userId" | "pluginId" | "enabled">;
const row = (r: Partial<Row>): Row => ({
  workspaceId: "ws-a",
  userId: USER,
  pluginId: "product",
  enabled: true,
  ...r,
});

/** Routes the two pluginConfig.findMany calls: own rows vs. admin rows. */
function mockConfigs(own: Row[], admin: Row[]): void {
  db.pluginConfig.findMany.mockImplementation(((args: { where: { userId: unknown } }) =>
    Promise.resolve(typeof args.where.userId === "string" ? own : admin)) as never);
}

function mockMembers(members: Array<Pick<WorkspaceUser, "workspaceId" | "userId" | "role">>): void {
  db.workspaceUser.findMany.mockResolvedValue(members as WorkspaceUser[]);
}

beforeEach(() => mockReset(db));

describe("resolvePluginStatesForWorkspaces", () => {
  it("answers every workspace with a fixed number of queries", async () => {
    mockMembers([
      { workspaceId: "ws-a", userId: USER, role: "member" },
      { workspaceId: "ws-b", userId: USER, role: "member" },
      { workspaceId: "ws-a", userId: "owner-a", role: "owner" },
      { workspaceId: "ws-b", userId: "owner-b", role: "owner" },
    ]);
    mockConfigs([], [row({ userId: "owner-a" }), row({ workspaceId: "ws-b", userId: "owner-b", enabled: false })]);

    const result = await resolvePluginStatesForWorkspaces(db, USER, ["ws-a", "ws-b", "ws-c"]);

    expect(result.get("ws-a")?.get("product")).toBe(true);
    expect(result.get("ws-b")?.get("product")).toBe(false);
    expect(result.get("ws-c")?.size).toBe(0);
    expect(db.pluginConfig.findMany).toHaveBeenCalledTimes(2);
    expect(db.workspaceUser.findMany).toHaveBeenCalledTimes(1);
  });

  it("lets the caller's own row beat the admin default", async () => {
    mockMembers([
      { workspaceId: "ws-a", userId: USER, role: "member" },
      { workspaceId: "ws-a", userId: "owner-a", role: "owner" },
    ]);
    mockConfigs([row({ enabled: false })], [row({ userId: "owner-a", enabled: true })]);

    const result = await resolvePluginStatesForWorkspaces(db, USER, ["ws-a"]);

    expect(result.get("ws-a")?.get("product")).toBe(false);
  });

  it("uses the newest admin row when admins disagree", async () => {
    mockMembers([
      { workspaceId: "ws-a", userId: USER, role: "member" },
      { workspaceId: "ws-a", userId: "owner-a", role: "owner" },
      { workspaceId: "ws-a", userId: "admin-a", role: "admin" },
    ]);
    mockConfigs([], [row({ userId: "admin-a", enabled: false }), row({ userId: "owner-a", enabled: true })]);

    const result = await resolvePluginStatesForWorkspaces(db, USER, ["ws-a"]);

    expect(result.get("ws-a")?.get("product")).toBe(false);
  });

  it("gives no admin defaults for a workspace the caller is not in", async () => {
    mockMembers([{ workspaceId: "ws-x", userId: "owner-x", role: "owner" }]);
    mockConfigs([], [row({ workspaceId: "ws-x", userId: "owner-x" })]);

    const result = await resolvePluginStatesForWorkspaces(db, USER, ["ws-x"]);

    expect(result.get("ws-x")?.size).toBe(0);
    // Nobody to take defaults from, so the admin query is skipped.
    expect(db.pluginConfig.findMany).toHaveBeenCalledTimes(1);
  });

  it("ignores a user's rows in a workspace where they are only a member", async () => {
    // "dual" owns ws-a but is a plain member of ws-b.
    mockMembers([
      { workspaceId: "ws-a", userId: USER, role: "member" },
      { workspaceId: "ws-b", userId: USER, role: "member" },
      { workspaceId: "ws-a", userId: "dual", role: "owner" },
    ]);
    mockConfigs([], [row({ workspaceId: "ws-b", userId: "dual", enabled: true })]);

    const result = await resolvePluginStatesForWorkspaces(db, USER, ["ws-a", "ws-b"]);

    expect(result.get("ws-b")?.has("product")).toBe(false);
  });

  it("makes no queries for an empty list", async () => {
    const result = await resolvePluginStatesForWorkspaces(db, USER, []);

    expect(result.size).toBe(0);
    expect(db.pluginConfig.findMany).not.toHaveBeenCalled();
  });
});
