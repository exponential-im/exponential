/**
 * The inbox's workspace filter: how rows are matched to a workspace and how
 * each tab's WHERE is narrowed. Mocked Prisma — no DB.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import {
  actionInWorkspaceWhere,
  notificationInWorkspaceWhere,
  resolveNotificationWorkspaces,
  scopeTo,
  workspaceIdFromMetadata,
  workspaceSlugFromHref,
} from "../workspaceScope";
import { countWaitingOnMe, listWaitingOnMe } from "../waitingOnMe";
import { countDelegated } from "../delegated";

const USER = "u1";
const WS = "ws-1";
const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

describe("workspaceSlugFromHref", () => {
  it("reads the slug of a /w/<slug>/ route", () => {
    expect(workspaceSlugFromHref("/w/acme/actions/a1")).toBe("acme");
    expect(workspaceSlugFromHref("/w/acme/settings?section=members")).toBe("acme");
    expect(workspaceSlugFromHref("/w/acme")).toBe("acme");
  });

  it("is null for routes outside a workspace", () => {
    expect(workspaceSlugFromHref("/recording/m1")).toBeNull();
    expect(workspaceSlugFromHref("/today")).toBeNull();
    expect(workspaceSlugFromHref(null)).toBeNull();
  });
});

describe("workspaceIdFromMetadata", () => {
  it("reads a string workspaceId and ignores anything else", () => {
    expect(workspaceIdFromMetadata({ workspaceId: WS })).toBe(WS);
    expect(workspaceIdFromMetadata({ workspaceId: "" })).toBeNull();
    expect(workspaceIdFromMetadata({ workspaceId: 3 })).toBeNull();
    expect(workspaceIdFromMetadata(null)).toBeNull();
  });
});

describe("actionInWorkspaceWhere and scopeTo", () => {
  it("an action is in its own workspace, or its project's when it has none", () => {
    expect(actionInWorkspaceWhere(WS)).toEqual({
      OR: [{ workspaceId: WS }, { workspaceId: null, project: { workspaceId: WS } }],
    });
  });

  it("leaves the WHERE alone without a workspace, and ANDs the scope with one", () => {
    const where = { userId: USER };
    expect(scopeTo(where, null)).toBe(where);
    expect(scopeTo<object>(where, { workspaceId: WS })).toEqual({
      AND: [where, { workspaceId: WS }],
    });
  });
});

describe("notificationInWorkspaceWhere", () => {
  beforeEach(() => mockReset(db));

  it("matches the metadata's workspaceId or a deeplink into the workspace, its root included", async () => {
    db.workspace.findUnique.mockResolvedValue({ slug: "acme" } as never);
    expect(await notificationInWorkspaceWhere(db, WS)).toEqual({
      OR: [
        { metadata: { path: ["workspaceId"], equals: WS } },
        { deeplink: "/w/acme" },
        { deeplink: { startsWith: "/w/acme/" } },
        { deeplink: { startsWith: "/w/acme?" } },
        { deeplink: { startsWith: "/w/acme#" } },
      ],
    });
  });

  it("falls back to the metadata alone for an unknown workspace", async () => {
    db.workspace.findUnique.mockResolvedValue(null);
    expect(await notificationInWorkspaceWhere(db, WS)).toEqual({
      OR: [{ metadata: { path: ["workspaceId"], equals: WS } }],
    });
  });
});

describe("resolveNotificationWorkspaces", () => {
  beforeEach(() => mockReset(db));

  it("names each row's workspace in one query, metadata first, then the deeplink", async () => {
    const acme = { id: WS, slug: "acme", name: "Acme" };
    const beta = { id: "ws-2", slug: "beta", name: "Beta" };
    db.workspace.findMany.mockResolvedValue([acme, beta] as never);

    const result = await resolveNotificationWorkspaces(db, [
      { deeplink: "/recording/m1", metadata: { workspaceId: WS } },
      { deeplink: "/w/beta/actions/a1", metadata: null },
      { deeplink: "/today", metadata: null },
    ]);

    expect(result).toEqual([acme, beta, null]);
    expect(db.workspace.findMany).toHaveBeenCalledTimes(1);
    expect(db.workspace.findMany.mock.calls[0]![0]!.where).toEqual({
      OR: [{ id: { in: [WS] } }, { slug: { in: ["beta"] } }],
    });
  });

  it("does not query when no row names a workspace", async () => {
    expect(await resolveNotificationWorkspaces(db, [{ deeplink: "/today", metadata: null }])).toEqual([
      null,
    ]);
    expect(db.workspace.findMany).not.toHaveBeenCalled();
  });
});

describe("tabs narrowed to one workspace", () => {
  beforeEach(() => {
    mockReset(db);
    db.decision.count.mockResolvedValue(0);
    db.transcriptionSession.count.mockResolvedValue(0);
    db.ticket.count.mockResolvedValue(0);
    db.action.count.mockResolvedValue(0);
    db.agentRun.count.mockResolvedValue(0);
  });

  it("Waiting on me scopes every kind to the workspace", async () => {
    await countWaitingOnMe(db, USER, new Date(2026, 11, 18), WS);

    for (const call of db.decision.count.mock.calls) {
      expect(call[0]!.where!.AND).toContainEqual({ workspaceId: WS });
    }
    expect(db.transcriptionSession.count.mock.calls[0]![0]!.where!.AND).toContainEqual({
      workspaceId: WS,
    });
    expect(db.ticket.count.mock.calls[0]![0]!.where!.AND).toContainEqual({
      product: { workspaceId: WS },
    });
    expect(db.action.count.mock.calls[0]![0]!.where!.AND).toContainEqual(
      actionInWorkspaceWhere(WS),
    );
    expect(db.agentRun.count.mock.calls[0]![0]!.where!.AND).toContainEqual({
      action: actionInWorkspaceWhere(WS),
    });
  });

  it("Waiting on me lists with the same scope as it counts", async () => {
    db.decision.findMany.mockResolvedValue([]);
    db.transcriptionSession.findMany.mockResolvedValue([]);
    db.ticket.findMany.mockResolvedValue([]);
    db.action.findMany.mockResolvedValue([]);
    db.agentRun.findMany.mockResolvedValue([]);

    await listWaitingOnMe(db, USER, new Date(2026, 11, 18), WS);

    expect(db.ticket.findMany.mock.calls[0]![0]!.where).toEqual(
      db.ticket.count.mock.calls[0]![0]!.where,
    );
    expect(db.action.findMany.mock.calls[0]![0]!.where).toEqual(
      db.action.count.mock.calls[0]![0]!.where,
    );
  });

  it("Delegated scopes every group to actions in the workspace", async () => {
    await countDelegated(db, USER, new Date(2026, 11, 18), WS);

    expect(db.agentRun.count).toHaveBeenCalledTimes(4);
    for (const call of db.agentRun.count.mock.calls) {
      expect(call[0]!.where!.AND).toContainEqual({ action: actionInWorkspaceWhere(WS) });
    }
  });
});
