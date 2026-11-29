import { describe, it, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  normalizeGithubLogin,
  resolveGithubIdentities,
  setWorkspaceGithubLogin,
} from "../memberLogins";

describe("normalizeGithubLogin", () => {
  it.each([
    ["octocat", "octocat"],
    ["  @Octo-Cat ", "Octo-Cat"],
    ["https://github.com/octocat/", "octocat"],
    ["github.com/octocat", "octocat"],
  ])("accepts %j as %j", (input, expected) => {
    expect(normalizeGithubLogin(input)).toBe(expected);
  });

  it.each(["", "-octocat", "octo--cat", "octo cat", "a".repeat(40), "octocat/repo"])(
    "rejects %j",
    (input) => {
      expect(normalizeGithubLogin(input)).toBeNull();
    },
  );
});

describe("resolveGithubIdentities", () => {
  it("prefers the member's own account, then the newest workspace-set username", async () => {
    const db = {
      integration: {
        findMany: vi.fn().mockResolvedValue([
          { userId: "u1", credentials: [{ key: JSON.stringify({ githubUsername: "own-login" }) }] },
        ]),
      },
      integrationUserMapping: {
        findMany: vi.fn().mockResolvedValue([
          { userId: "u1", externalUserId: "admin-set" },
          { userId: "u2", externalUserId: "newest" },
          { userId: "u2", externalUserId: "older" },
        ]),
      },
      user: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const identities = await resolveGithubIdentities(db, "ws-1", ["u1", "u2", "u3"]);

    expect(identities.get("u1")).toEqual({ login: "own-login", source: "account" });
    expect(identities.get("u2")).toEqual({ login: "newest", source: "workspace" });
    expect(identities.has("u3")).toBe(false);
  });

  it("does not treat the workspace's App installation as the installer's own account", async () => {
    const db = {
      integration: { findMany: vi.fn().mockResolvedValue([]) },
      integrationUserMapping: { findMany: vi.fn().mockResolvedValue([]) },
      user: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    await resolveGithubIdentities(db, "ws-1", ["u1"]);

    // The installation row's metadata login is the org the App is installed
    // on, so it must be filtered out of the "connected accounts" query.
    const where = (db.integration.findMany as ReturnType<typeof vi.fn>).mock.calls[0]![0].where;
    expect(where).toMatchObject({
      workspaceId: "ws-1",
      provider: "github",
      type: { not: "github_app_installation" },
    });
  });

  it("ignores a workspace-set username that is another member's connected account", async () => {
    const db = {
      integration: {
        findMany: vi.fn().mockResolvedValue([
          { userId: "alice", credentials: [{ key: JSON.stringify({ githubUsername: "Alice-GH" }) }] },
        ]),
      },
      integrationUserMapping: {
        findMany: vi.fn().mockResolvedValue([{ userId: "bob", externalUserId: "alice-gh" }]),
      },
      user: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const identities = await resolveGithubIdentities(db, "ws-1", ["alice", "bob"]);

    expect(identities.get("alice")).toEqual({ login: "Alice-GH", source: "account" });
    expect(identities.has("bob")).toBe(false);
  });

  it("ignores the collision even when only the workspace-set member is requested", async () => {
    const db = {
      integration: {
        // Workspace-wide: Alice's account is found though only Bob is asked for.
        findMany: vi.fn().mockResolvedValue([
          { userId: "alice", credentials: [{ key: JSON.stringify({ githubUsername: "Alice-GH" }) }] },
        ]),
      },
      integrationUserMapping: {
        findMany: vi.fn().mockResolvedValue([{ userId: "bob", externalUserId: "alice-gh" }]),
      },
      user: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const identities = await resolveGithubIdentities(db, "ws-1", ["bob"]);

    expect(identities.size).toBe(0);
  });

  it("puts a linked GitHub identity first, and it outranks others' weaker links", async () => {
    const db = {
      integration: {
        findMany: vi.fn().mockResolvedValue([
          { userId: "u1", credentials: [{ key: JSON.stringify({ githubUsername: "u1-account" }) }] },
          // Bob's integration names a login Carol proved is hers.
          { userId: "bob", credentials: [{ key: JSON.stringify({ githubUsername: "carol-gh" }) }] },
        ]),
      },
      integrationUserMapping: {
        findMany: vi.fn().mockResolvedValue([
          // An admin gave Dave the login Carol linked.
          { userId: "dave", externalUserId: "Carol-GH" },
        ]),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([
          { id: "u1", githubLogin: "u1-linked" },
          { id: "carol", githubLogin: "carol-gh" },
        ]),
      },
    } as unknown as PrismaClient;

    const identities = await resolveGithubIdentities(db, "ws-1", ["u1", "bob", "dave"]);

    expect(identities.get("u1")).toEqual({ login: "u1-linked", source: "claim" });
    expect(identities.has("bob")).toBe(false);
    expect(identities.has("dave")).toBe(false);
    // Asked for the requested users' claims and for whoever holds the named logins.
    const where = (db.user.findMany as ReturnType<typeof vi.fn>).mock.calls[0]![0].where;
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { id: { in: ["u1", "bob", "dave"] } },
        { githubLogin: { equals: "Carol-GH", mode: "insensitive" } },
      ]),
    );
  });
});

describe("setWorkspaceGithubLogin", () => {
  function makeDb(
    installation: { id: string } | null,
    accounts: { userId: string; login: string }[] = [],
    claimant: { id: string } | null = null,
  ) {
    const db = {
      integration: {
        findFirst: vi.fn().mockResolvedValue(installation),
        findMany: vi.fn().mockResolvedValue(
          accounts.map((a) => ({
            userId: a.userId,
            credentials: [{ key: JSON.stringify({ githubUsername: a.login }) }],
          })),
        ),
      },
      user: { findFirst: vi.fn().mockResolvedValue(claimant) },
      integrationUserMapping: {
        deleteMany: vi.fn().mockReturnValue("delete-op"),
        create: vi.fn().mockReturnValue("create-op"),
      },
      $transaction: vi.fn().mockResolvedValue([]),
    };
    return db;
  }

  it("replaces the member's login and takes it from anyone who had it", async () => {
    const db = makeDb({ id: "inst-1" });
    await setWorkspaceGithubLogin(db as unknown as PrismaClient, {
      workspaceId: "ws-1",
      userId: "u1",
      login: "@Octocat",
    });

    expect(db.integrationUserMapping.deleteMany).toHaveBeenCalledWith({
      where: {
        integrationId: "inst-1",
        OR: [
          { userId: "u1" },
          { externalUserId: { equals: "Octocat", mode: "insensitive" } },
        ],
      },
    });
    expect(db.integrationUserMapping.create).toHaveBeenCalledWith({
      data: { integrationId: "inst-1", externalUserId: "Octocat", userId: "u1" },
    });
    expect(db.$transaction).toHaveBeenCalledWith(["delete-op", "create-op"]);
  });

  it("refuses a login another member connected themselves", async () => {
    const db = makeDb({ id: "inst-1" }, [{ userId: "alice", login: "Alice-GH" }]);
    await expect(
      setWorkspaceGithubLogin(db as unknown as PrismaClient, {
        workspaceId: "ws-1",
        userId: "bob",
        login: "alice-gh",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a login another user linked as their GitHub identity", async () => {
    const db = makeDb({ id: "inst-1" }, [], { id: "carol" });
    await expect(
      setWorkspaceGithubLogin(db as unknown as PrismaClient, {
        workspaceId: "ws-1",
        userId: "bob",
        login: "Carol-GH",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.user.findFirst).toHaveBeenCalledWith({
      where: { id: { not: "bob" }, githubLogin: { equals: "Carol-GH", mode: "insensitive" } },
      select: { id: true },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("lets a member be given the login of their own connected account", async () => {
    const db = makeDb({ id: "inst-1" }, [{ userId: "alice", login: "Alice-GH" }]);
    await setWorkspaceGithubLogin(db as unknown as PrismaClient, {
      workspaceId: "ws-1",
      userId: "alice",
      login: "Alice-GH",
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("clears the member's login when given null", async () => {
    const db = makeDb({ id: "inst-1" });
    await setWorkspaceGithubLogin(db as unknown as PrismaClient, {
      workspaceId: "ws-1",
      userId: "u1",
      login: null,
    });
    expect(db.integrationUserMapping.create).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledWith(["delete-op"]);
  });

  it("refuses an invalid username", async () => {
    const db = makeDb({ id: "inst-1" });
    await expect(
      setWorkspaceGithubLogin(db as unknown as PrismaClient, {
        workspaceId: "ws-1",
        userId: "u1",
        login: "not a login",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("needs the workspace's GitHub App installation", async () => {
    const db = makeDb(null);
    await expect(
      setWorkspaceGithubLogin(db as unknown as PrismaClient, {
        workspaceId: "ws-1",
        userId: "u1",
        login: "octocat",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});
