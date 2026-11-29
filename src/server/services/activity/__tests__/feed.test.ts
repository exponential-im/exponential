/**
 * Unit tests for the activity feed read-side source filter + channel-summary
 * mapping (ADR-0023). Mocked Prisma — no real DB.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import { getActivityFeed, getAggregatedActivityFeed } from "../feed";

const WORKSPACE_ID = "ws-1";
const VIEWER_ID = "viewer-1";

function channelRow() {
  return {
    id: "evt-1",
    createdAt: new Date("2026-06-17T00:00:00.000Z"),
    entityType: "channel_summary",
    entityId: "whatsapp:123@g.us:2026-06-16T00:00:00.000Z",
    action: "summarized",
    metadata: {
      provider: "whatsapp",
      displayName: "Senior Staff Updates",
      summary: "Alice shipped the release; Bob is blocked on the API key.",
      projectId: "proj-1",
    },
    user: null,
  };
}

describe("getActivityFeed — channel summaries + source filter", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
    // Identity lookups (feedIdentity.ts): nobody owns or claims anything here.
    db.externalAgent.findMany.mockResolvedValue([] as never);
    db.workspaceUser.findMany.mockResolvedValue([] as never);
    db.integration.findMany.mockResolvedValue([] as never);
    db.integrationUserMapping.findMany.mockResolvedValue([] as never);
    db.user.findMany.mockResolvedValue([] as never);
  });

  it("maps a channel_summary row to a channel ref with the routed project", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([channelRow()] as never);
    db.project.findMany.mockResolvedValue([
      { id: "proj-1", slug: "release", name: "Release" },
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.source).toBe("whatsapp");
    expect(event.actor).toBeNull(); // never a human avatar
    expect(event.channel).toEqual({
      provider: "whatsapp",
      displayName: "Senior Staff Updates",
      summary: "Alice shipped the release; Bob is blocked on the API key.",
      projectId: "proj-1",
      projectSlug: "release",
      projectName: "Release",
    });
  });

  it("filters to a provider's channel_summary rows when source is a provider", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([] as never);

    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, source: "whatsapp" });

    expect(db.workspaceActivityEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          entityType: "channel_summary",
          metadata: { path: ["provider"], equals: "whatsapp" },
        }),
      }),
    );
  });

  it("excludes channel summaries and hidden types when source is internal", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([] as never);

    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, source: "internal" });

    expect(db.workspaceActivityEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          entityType: { notIn: ["channel_summary", "ticket_sync_run"] },
        }),
      }),
    );
  });

  it("excludes only hidden types for 'all' (default)", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([] as never);

    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, source: "all" });

    const call = db.workspaceActivityEvent.findMany.mock.calls[0]![0]!;
    expect(call.where).toMatchObject({
      entityType: { notIn: ["ticket_sync_run"] },
    });
    expect(call.where).not.toHaveProperty("metadata");
  });

  // The regression this guards: "internal" used to mean "not a channel
  // summary", which quietly filed every merged PR under the Exponential chip
  // once GitHub started writing feed rows.
  it("excludes GitHub rows from internal, not just channel summaries", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([] as never);

    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, source: "internal" });

    expect(db.workspaceActivityEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          entityType: { notIn: ["channel_summary", "ticket_sync_run"] },
          NOT: { entityType: { startsWith: "github" } },
        }),
      }),
    );
  });

  it("selects only GitHub rows when source is github", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([] as never);

    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, source: "github" });

    expect(db.workspaceActivityEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          entityType: { startsWith: "github" },
        }),
      }),
    );
  });

  it("resolves a github row into a GitHubRef the row component can render", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      {
        id: "evt-gh",
        createdAt: new Date("2026-08-04T19:54:42.000Z"),
        entityType: "github_pull_request",
        // Two-digit PR number on purpose: the repo's hardcoded-colour
        // pre-commit check reads a hash followed by 3-8 hex digits as a colour
        // literal, so a three-digit PR ref here would fail the commit.
        entityId: "exponential-im/exponential#64",
        action: "completed",
        metadata: {
          title: "feat: grant agents access to multiple workspaces at once",
          repoFullName: "exponential-im/exponential",
          repoUrl: "https://github.com/exponential-im/exponential",
          branchName: "feat/agent-workspaces",
          prNumber: 497,
          prUrl: "https://github.com/exponential-im/exponential/pull/497",
          author: "positonic",
          merged: true,
        },
        user: null,
      },
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.source).toBe("github");
    expect(events[0]!.channel).toBeNull();
    expect(events[0]!.github).toEqual(
      expect.objectContaining({
        kind: "pull_request",
        repoFullName: "exponential-im/exponential",
        prNumber: 497,
        author: "positonic",
        merged: true,
      }),
    );
    // The PR title, not the raw entity id, is what the sentence renders.
    expect(events[0]!.entityRef).toBe(
      "feat: grant agents access to multiple workspaces at once",
    );
  });
});

describe("activity feeds — the \"Mine\" actor filter", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
    db.workspaceActivityEvent.findMany.mockResolvedValue([] as never);
  });

  it("narrows the workspace feed to the actor's own events", async () => {
    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, actorUserId: "user-1" });

    const call = db.workspaceActivityEvent.findMany.mock.calls[0]![0]!;
    expect(call.where).toMatchObject({ workspaceId: WORKSPACE_ID, userId: "user-1" });
  });

  it("narrows the cross-workspace feed to the actor's own events", async () => {
    await getAggregatedActivityFeed(db, { viewerId: VIEWER_ID,
      workspaceIds: [WORKSPACE_ID, "ws-2"],
      actorUserId: "user-1",
    });

    const call = db.workspaceActivityEvent.findMany.mock.calls[0]![0]!;
    expect(call.where).toMatchObject({
      workspaceId: { in: [WORKSPACE_ID, "ws-2"] },
      userId: "user-1",
    });
  });

  it("leaves the actor unfiltered without actorUserId", async () => {
    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    const call = db.workspaceActivityEvent.findMany.mock.calls[0]![0]!;
    expect(call.where).not.toHaveProperty("userId");
  });
});

function okrRow(
  entityType: string,
  entityId: string,
  metadata: Record<string, unknown> | null = null,
  action = "created",
) {
  return {
    id: `evt-${entityType}-${entityId}`,
    createdAt: new Date("2026-06-17T00:00:00.000Z"),
    entityType,
    entityId,
    action,
    metadata,
    user: null,
  };
}

describe("getActivityFeed — OKR drawer deep-links (drawerParam)", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
  });

  async function drawerParamOf(row: ReturnType<typeof okrRow>) {
    db.workspaceActivityEvent.findMany.mockResolvedValue([row] as never);
    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });
    return events[0]!.drawerParam;
  }

  it("targets the objective drawer from a goal row's entityId", async () => {
    expect(await drawerParamOf(okrRow("goal", "42", { title: "Grow" }))).toBe(
      "objective:42",
    );
  });

  it("targets the parent objective from metadata.goalId on child rows (number or string)", async () => {
    expect(
      await drawerParamOf(okrRow("goal_update", "upd-1", { goalId: 42 })),
    ).toBe("objective:42");
    expect(
      await drawerParamOf(okrRow("goal_comment", "cmt-1", { goalId: "42" })),
    ).toBe("objective:42");
  });

  it("targets the KR drawer from entityId on create/delete rows", async () => {
    expect(await drawerParamOf(okrRow("key_result", "kr-1", { title: "KR" }))).toBe(
      "keyResult:kr-1",
    );
  });

  it("prefers metadata.keyResultId on check-in rows (entityId is the check-in)", async () => {
    expect(
      await drawerParamOf(
        okrRow("key_result", "ci-1", { keyResultId: "kr-9" }, "checked_in"),
      ),
    ).toBe("keyResult:kr-9");
  });

  it("targets the parent KR from metadata on KR comment rows, null when absent", async () => {
    expect(
      await drawerParamOf(
        okrRow("key_result_comment", "cmt-2", { keyResultId: "kr-9" }),
      ),
    ).toBe("keyResult:kr-9");
    expect(
      await drawerParamOf(okrRow("key_result_comment", "cmt-3", {})),
    ).toBeNull();
  });

  it("is null for deleted rows — the target is gone, never link it", async () => {
    expect(
      await drawerParamOf(okrRow("goal", "42", { title: "Gone" }, "deleted")),
    ).toBeNull();
    expect(
      await drawerParamOf(okrRow("key_result", "kr-1", { title: "Gone" }, "deleted")),
    ).toBeNull();
  });

  it("is null for non-OKR rows", async () => {
    expect(await drawerParamOf(okrRow("action", "act-1", { name: "Task" }))).toBeNull();
    expect(
      await drawerParamOf(okrRow("ticket", "tkt-1", { title: "T" })),
    ).toBeNull();
  });
});

describe("agent-run rows", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
    // Identity lookups (feedIdentity.ts): nobody owns or claims anything here.
    db.externalAgent.findMany.mockResolvedValue([] as never);
    db.workspaceUser.findMany.mockResolvedValue([] as never);
    db.integration.findMany.mockResolvedValue([] as never);
    db.integrationUserMapping.findMany.mockResolvedValue([] as never);
    db.user.findMany.mockResolvedValue([] as never);
  });

  function agentRunRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "evt-run",
      createdAt: new Date("2026-11-14T10:00:00.000Z"),
      entityType: "agent_run",
      entityId: "run-a1b2c3d4e5",
      action: "completed",
      metadata: {
        title: "Fix sharing bug",
        actionId: "action-1",
        status: "SUCCEEDED",
        summary: "Found the missing grant check and added a test.",
      },
      user: { id: "shadow-1", name: "Aria", image: null, isAgent: true },
      ...overrides,
    };
  }

  it("names the action the run worked on and carries the run's summary", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([agentRunRow()] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    const event = events[0]!;
    expect(event.entityRef).toBe("Fix sharing bug");
    expect(event.hint.template).toBe("{actor} completed a run on {entityRef}");
    expect(event.agentRun).toEqual({
      actionId: "action-1",
      summary: "Found the missing grant check and added a test.",
    });
  });

  it("renders a run that did not succeed as failed, with no summary when it left none", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      agentRunRow({
        action: "failed",
        metadata: { title: "Fix sharing bug", actionId: "action-1", status: "TIMED_OUT", summary: null },
      }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.hint).toEqual({
      template: "{actor}'s run failed on {entityRef}",
      iconKind: "failed",
    });
    expect(events[0]!.agentRun).toEqual({ actionId: "action-1", summary: null });
  });

  it("falls back to the id slice for a run recorded before titles were stored", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      agentRunRow({ metadata: { actionId: "action-1", status: "SUCCEEDED", summary: null } }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.entityRef).toBe("run-a1b2");
    expect(events[0]!.hint.template).toBe("{actor} completed a run on {entityRef}");
  });

  it("leaves agentRun null on every other kind of row", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      agentRunRow({ entityType: "action", action: "created", metadata: { title: "Write docs" } }),
    ] as never);

    const { events } = await getAggregatedActivityFeed(db, { viewerId: VIEWER_ID, workspaceIds: [WORKSPACE_ID] });

    expect(events[0]!.agentRun).toBeNull();
  });
});

describe("page rows — read-time access filter", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
  });

  const AT = new Date("2026-11-14T10:00:00.000Z");
  let seq = 0;
  function row(entityType: string, entityId: string, title: string) {
    seq += 1;
    return {
      id: `evt-${String(1000 - seq)}`,
      // Newest first, one second apart, in the order the rows are built.
      createdAt: new Date(AT.getTime() - seq * 1000),
      entityType,
      entityId,
      action: entityType === "page" ? "updated" : "created",
      metadata: { title },
      user: { id: "user-1", name: "James", image: null, isAgent: false },
    };
  }
  const pageRow = (pageId: string, title: string) => row("page", pageId, title);
  const actionRow = (title: string) => row("action", `action-${title}`, title);

  /** The viewer can open exactly these pages. */
  function viewerCanOpen(...pageIds: string[]) {
    db.knowledgePage.findMany.mockImplementation(((args: {
      where: { AND: [{ id: { in: string[] } }, unknown] };
    }) =>
      Promise.resolve(
        args.where.AND[0].id.in
          .filter((id) => pageIds.includes(id))
          .map((id) => ({ id })),
      )) as never);
  }

  it("shows a page row to a viewer who can open the page and drops it for one who cannot", async () => {
    const rows = [pageRow("page-open", "Pages home PRD"), pageRow("page-private", "Reorg plan")];
    db.workspaceActivityEvent.findMany.mockResolvedValue(rows as never);
    viewerCanOpen("page-open");

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events.map((e) => e.entityRef)).toEqual(["Pages home PRD"]);
  });

  it("asks the page access resolver about the viewer, for the fetched page ids only", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      pageRow("page-a", "A"),
      pageRow("page-a", "A"),
      pageRow("page-b", "B"),
    ] as never);
    viewerCanOpen("page-a", "page-b");

    await getAggregatedActivityFeed(db, { viewerId: VIEWER_ID, workspaceIds: [WORKSPACE_ID] });

    expect(db.knowledgePage.findMany).toHaveBeenCalledTimes(1);
    const where = db.knowledgePage.findMany.mock.calls[0]![0]!.where as {
      AND: [{ id: { in: string[] } }, Record<string, unknown>];
    };
    expect(where.AND[0]).toEqual({ id: { in: ["page-a", "page-b"] } });
    // The second clause is `buildKnowledgePageAccessWhere(viewerId)` — never a
    // reimplementation — and it names the viewer.
    expect(JSON.stringify(where.AND[1])).toContain(VIEWER_ID);
  });

  it("never drops a row that is not a page, and makes no page query when there are none", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      actionRow("Write docs"),
      actionRow("Ship it"),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events.map((e) => e.entityRef)).toEqual(["Write docs", "Ship it"]);
    expect(db.knowledgePage.findMany).not.toHaveBeenCalled();
  });

  it("drops the row for a page that has been deleted", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([pageRow("page-gone", "Old notes")] as never);
    viewerCanOpen(); // the access query finds no such page

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events).toEqual([]);
  });

  it("advances the cursor past filtered rows, so the next page neither skips nor repeats", async () => {
    // limit 2 → the reader fetches 3. The last row SHOWN is the action; the
    // last row FETCHED on the page is the private page after it.
    const fetched = [actionRow("Visible"), pageRow("page-private", "Hidden"), actionRow("Next page")];
    db.workspaceActivityEvent.findMany.mockResolvedValue(fetched as never);
    viewerCanOpen();

    const { events, nextCursor } = await getActivityFeed(db, {
      viewerId: VIEWER_ID,
      workspaceId: WORKSPACE_ID,
      limit: 2,
    });

    expect(events.map((e) => e.entityRef)).toEqual(["Visible"]);
    const cursor = JSON.parse(Buffer.from(nextCursor!, "base64url").toString("utf8")) as {
      id: string;
    };
    expect(cursor.id).toBe(fetched[1]!.id);
  });

  it("fetches again when a whole page is filtered out and older rows remain", async () => {
    const hidden = [pageRow("page-private", "Hidden 1"), pageRow("page-private", "Hidden 2")];
    const older = [actionRow("Older, visible")];
    db.workspaceActivityEvent.findMany
      // limit 2: two hidden rows plus one extra → more rows exist.
      .mockResolvedValueOnce([...hidden, older[0]!] as never)
      .mockResolvedValueOnce(older as never);
    viewerCanOpen();

    const { events, nextCursor } = await getActivityFeed(db, {
      viewerId: VIEWER_ID,
      workspaceId: WORKSPACE_ID,
      limit: 2,
    });

    expect(events.map((e) => e.entityRef)).toEqual(["Older, visible"]);
    expect(nextCursor).toBeNull();
    expect(db.workspaceActivityEvent.findMany).toHaveBeenCalledTimes(2);
    // The second fetch continues from the last row of the first one.
    const secondWhere = db.workspaceActivityEvent.findMany.mock.calls[1]![0]!.where as {
      OR: [unknown, { AND: [unknown, { id: { lt: string } }] }];
    };
    expect(secondWhere.OR[1].AND[1]).toEqual({ id: { lt: hidden[1]!.id } });
  });

  it("steps over every other row of a page it found the viewer cannot open", async () => {
    // One private page with a long run of edits must not cost a fetch per
    // page of rows: the next fetch leaves all of its rows out.
    db.workspaceActivityEvent.findMany
      .mockResolvedValueOnce([
        pageRow("page-private", "Hidden"),
        pageRow("page-other-private", "Hidden too"),
        pageRow("page-private", "Hidden"),
      ] as never)
      .mockResolvedValueOnce([actionRow("Older, visible")] as never);
    viewerCanOpen();

    const { events } = await getAggregatedActivityFeed(db, {
      viewerId: VIEWER_ID,
      workspaceIds: [WORKSPACE_ID],
      limit: 2,
      source: "internal",
    });

    expect(events.map((e) => e.entityRef)).toEqual(["Older, visible"]);
    const [firstCall, secondCall] = db.workspaceActivityEvent.findMany.mock.calls;
    expect(firstCall![0]!.where).not.toHaveProperty("AND");
    expect(secondCall![0]!.where).toMatchObject({
      AND: [
        {
          NOT: {
            entityType: "page",
            entityId: { in: ["page-private", "page-other-private"] },
          },
        },
      ],
      // It composes with the source filter's own NOT rather than replacing it.
      NOT: { entityType: { startsWith: "github" } },
    });
  });

  it("gives up after a few all-filtered fetches and returns the cursor to continue from", async () => {
    // Every fetch is a full page of private pages with more behind it.
    db.workspaceActivityEvent.findMany.mockImplementation((() =>
      Promise.resolve([
        pageRow("page-private", "Hidden"),
        pageRow("page-private", "Hidden"),
        pageRow("page-private", "Hidden"),
      ])) as never);
    viewerCanOpen();

    const { events, nextCursor } = await getActivityFeed(db, {
      viewerId: VIEWER_ID,
      workspaceId: WORKSPACE_ID,
      limit: 2,
    });

    // Empty with a cursor means "nothing visible in this stretch, older rows
    // remain" — the feed surfaces keep Load more on screen for it.
    expect(events).toEqual([]);
    expect(nextCursor).not.toBeNull();
    // The first fetch plus three more rounds.
    expect(db.workspaceActivityEvent.findMany).toHaveBeenCalledTimes(4);
  });

  it("returns an empty final page without fetching again when nothing older remains", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([pageRow("page-private", "Hidden")] as never);
    viewerCanOpen();

    const page = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, limit: 2 });

    expect(page).toEqual({ events: [], nextCursor: null });
    expect(db.workspaceActivityEvent.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("time window", () => {
  it("keeps the window on every page: the cursor narrows it, it never replaces it", async () => {
    const db = mockDeep<PrismaClient>();
    db.workspaceActivityEvent.findMany.mockResolvedValue([] as never);
    const from = new Date("2026-11-09T00:00:00.000Z");
    const to = new Date("2026-11-15T23:59:59.999Z");
    const cursor = Buffer.from(
      JSON.stringify({ createdAt: "2026-11-12T10:00:00.000Z", id: "evt-5" }),
      "utf8",
    ).toString("base64url");

    await getAggregatedActivityFeed(db, {
      viewerId: VIEWER_ID,
      workspaceIds: [WORKSPACE_ID],
      window: { from, to },
      cursor,
    });

    const where = db.workspaceActivityEvent.findMany.mock.calls[0]![0]!.where as {
      createdAt: unknown;
      OR: unknown[];
    };
    // Two separate keys, so Prisma ANDs them: inside the week AND older than
    // the cursor. The cursor clause lives under `OR`, not `createdAt`.
    expect(where.createdAt).toEqual({ gte: from, lte: to });
    expect(where.OR).toHaveLength(2);
  });
});

describe("getActivityFeed — the person behind an event", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
    db.externalAgent.findMany.mockResolvedValue([] as never);
    db.workspaceUser.findMany.mockResolvedValue([] as never);
    db.integration.findMany.mockResolvedValue([] as never);
    db.integrationUserMapping.findMany.mockResolvedValue([] as never);
    db.user.findMany.mockResolvedValue([] as never);
  });

  const JAMES = { id: "user-james", name: "James Farrell", image: "james.png" };

  function row(overrides: Record<string, unknown>) {
    return {
      id: "evt-1",
      createdAt: new Date("2026-06-17T00:00:00.000Z"),
      entityType: "ticket",
      entityId: "ticket-1",
      action: "commented",
      metadata: null,
      user: null,
      ...overrides,
    };
  }

  it("puts an agent's event under the agent's owner", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({ user: { id: "shadow-1", name: "James (desktop)", image: null, isAgent: true } }),
    ] as never);
    db.externalAgent.findMany.mockResolvedValue([
      { name: "James (desktop)", shadowUserId: "shadow-1", owner: JAMES },
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.actor?.id).toBe("shadow-1");
    expect(events[0]!.person).toEqual(JAMES);
    expect(events[0]!.via).toEqual({ kind: "agent", name: "James (desktop)" });
  });

  it("a person's own event is theirs, with no via", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({ user: { ...JAMES, isAgent: false } }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.person).toEqual(JAMES);
    expect(events[0]!.via).toBeNull();
    expect(db.externalAgent.findMany).not.toHaveBeenCalled();
  });

  it("puts a GitHub row with no user under the member who claimed the login", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({
        entityType: "github_push",
        entityId: "push-1",
        action: "pushed",
        metadata: { author: "Positonic", repoFullName: "acme/app" },
      }),
    ] as never);
    db.workspaceUser.findMany.mockResolvedValue([{ user: JAMES }] as never);
    db.user.findMany.mockResolvedValue([
      { id: JAMES.id, githubLogin: "positonic" },
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.actor).toBeNull();
    expect(events[0]!.person).toEqual(JAMES);
    expect(events[0]!.via).toEqual({ kind: "github", login: "Positonic" });
  });

  it("leaves a GitHub login nobody here holds without a person", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({
        entityType: "github_push",
        entityId: "push-1",
        action: "pushed",
        metadata: { author: "dependabot[bot]", repoFullName: "acme/app" },
      }),
    ] as never);
    db.workspaceUser.findMany.mockResolvedValue([{ user: JAMES }] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.person).toBeNull();
    expect(events[0]!.via).toBeNull();
  });
});

describe("getActivityFeed — the person filter (actorId)", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
    db.workspaceActivityEvent.findMany.mockResolvedValue([] as never);
    db.externalAgent.findMany.mockResolvedValue([] as never);
    db.integration.findMany.mockResolvedValue([] as never);
    db.integrationUserMapping.findMany.mockResolvedValue([] as never);
    db.user.findMany.mockResolvedValue([] as never);
  });

  function actorClause() {
    const call = db.workspaceActivityEvent.findMany.mock.calls[0]![0]!;
    expect(call.where).not.toHaveProperty("userId");
    return (call.where!.AND as Array<{ OR: unknown[] }>)[0]!.OR;
  }

  it("covers the person, their agents and GitHub rows under their login", async () => {
    db.externalAgent.findMany.mockResolvedValue([
      { shadowUserId: "shadow-1" },
      { shadowUserId: "shadow-2" },
    ] as never);
    db.user.findMany.mockResolvedValue([
      { id: "user-james", githubLogin: "positonic" },
    ] as never);
    // The rows spell the login two ways; neither is the linked spelling.
    db.$queryRaw.mockResolvedValue([{ author: "Positonic" }, { author: "POSITONIC" }]);

    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, actorId: "user-james" });

    expect(actorClause()).toEqual([
      { userId: { in: ["user-james", "shadow-1", "shadow-2"] } },
      {
        userId: null,
        entityType: { startsWith: "github" },
        OR: [
          { metadata: { path: ["author"], equals: "Positonic" } },
          { metadata: { path: ["author"], equals: "POSITONIC" } },
        ],
      },
    ]);
    // The lookup compares lower-cased, scoped to this workspace.
    const [, workspaceArg, , loginArg] = db.$queryRaw.mock.calls[0]! as unknown[];
    expect(workspaceArg).toBe(WORKSPACE_ID);
    expect(loginArg).toBe("positonic");
  });

  it("adds no GitHub clause when no unattributed row carries the person's login", async () => {
    db.user.findMany.mockResolvedValue([
      { id: "user-james", githubLogin: "positonic" },
    ] as never);
    db.$queryRaw.mockResolvedValue([]);

    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, actorId: "user-james" });

    expect(actorClause()).toEqual([{ userId: { in: ["user-james"] } }]);
  });

  it("leaves the agents out when they are shown separately", async () => {
    await getActivityFeed(db, {
      viewerId: VIEWER_ID,
      workspaceId: WORKSPACE_ID,
      actorId: "user-james",
      splitAgents: true,
    });

    expect(db.externalAgent.findMany).not.toHaveBeenCalled();
    expect(actorClause()).toEqual([{ userId: { in: ["user-james"] } }]);
  });

  it("keeps the cursor's OR alongside the person clause", async () => {
    const cursor = Buffer.from(
      JSON.stringify({ createdAt: "2026-06-17T00:00:00.000Z", id: "evt-9" }),
      "utf8",
    ).toString("base64url");

    await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID, actorId: "user-james", cursor });

    const call = db.workspaceActivityEvent.findMany.mock.calls[0]![0]!;
    expect(call.where!.OR).toHaveLength(2);
    expect(call.where!.AND).toHaveLength(1);
  });
});

describe("getActivityFeed — titles, links and subjects", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
    db.externalAgent.findMany.mockResolvedValue([] as never);
    db.workspaceUser.findMany.mockResolvedValue([] as never);
    db.integration.findMany.mockResolvedValue([] as never);
    db.integrationUserMapping.findMany.mockResolvedValue([] as never);
    db.user.findMany.mockResolvedValue([] as never);
    db.project.findMany.mockResolvedValue([] as never);
    db.ticket.findMany.mockResolvedValue([
      { id: "ticket-1", title: "Seeded towns confirm their district", number: 41, product: { slug: "clear" } },
    ] as never);
  });

  function row(overrides: Record<string, unknown>) {
    return {
      id: "evt-1",
      createdAt: new Date("2026-06-17T00:00:00.000Z"),
      entityType: "ticket",
      entityId: "ticket-1",
      action: "status_changed",
      metadata: null,
      user: null,
      ...overrides,
    };
  }

  it("names and links a ticket whose event carries no title, with the status change", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({ metadata: { from: "IN_PROGRESS", to: "QA" } }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]).toMatchObject({
      entityRef: "Seeded towns confirm their district",
      entityPath: "/products/clear/tickets/41",
      subjectKey: "ticket:ticket-1",
      statusChange: { from: "IN_PROGRESS", to: "QA" },
    });
    expect(db.ticket.findMany.mock.calls[0]![0]!.where).toEqual({
      id: { in: ["ticket-1"] },
      product: { workspaceId: { in: [WORKSPACE_ID] } },
    });
  });

  it("puts a ticket comment under its ticket, with the comment as the snippet", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({
        entityType: "ticket_comment",
        entityId: "comment-1",
        action: "created",
        metadata: { ticketId: "ticket-1", snippet: "Label rules are live." },
      }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]).toMatchObject({
      entityRef: "Seeded towns confirm their district",
      entityPath: "/products/clear/tickets/41",
      subjectKey: "ticket:ticket-1",
      snippet: "Label rules are live.",
    });
  });

  it("keeps the short id for a ticket that is gone, with no link", async () => {
    db.ticket.findMany.mockResolvedValue([] as never);
    db.action.findMany.mockResolvedValue([] as never);
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({ entityId: "cmx1yu7kabcdef", metadata: { to: "QA" } }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.entityRef).toBe("cmx1yu7k");
    expect(events[0]!.entityPath).toBeNull();
  });

  it("names an action whose status change carries no name", async () => {
    db.action.findMany.mockResolvedValue([{ id: "action-1", name: "Book the venue" }] as never);
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({ entityType: "action", entityId: "action-1", metadata: { from: "ACTIVE", to: "COMPLETED" } }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]).toMatchObject({
      entityRef: "Book the venue",
      entityPath: "/actions/action-1",
      statusChange: { from: "ACTIVE", to: "COMPLETED" },
    });
    // Scoped to the workspace and to what the viewer may open.
    const where = db.action.findMany.mock.calls[0]![0]!.where as { AND: unknown[] };
    expect(where.AND[0]).toEqual({
      id: { in: ["action-1"] },
      workspaceId: { in: [WORKSPACE_ID] },
    });
    expect(JSON.stringify(where.AND[1])).toContain(`"createdById":"${VIEWER_ID}"`);
  });

  it("keeps the id slice for an action the viewer cannot open", async () => {
    // The access clause filtered it out: no row comes back.
    db.action.findMany.mockResolvedValue([] as never);
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({ entityType: "action", entityId: "cmprivate0001", metadata: { from: "ACTIVE", to: "COMPLETED" } }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.entityRef).toBe("cmprivat");
  });

  it("links actions and pages, and never a deleted entity", async () => {
    db.knowledgePage.findMany.mockResolvedValue([{ id: "page-1" }] as never);
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({ id: "a", entityType: "action", entityId: "action-1", action: "completed", metadata: { name: "Call" } }),
      row({ id: "b", entityType: "page", entityId: "page-1", action: "updated", metadata: { title: "PRD" } }),
      row({ id: "c", entityType: "action", entityId: "action-2", action: "deleted", metadata: { name: "Gone" } }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events.map((e) => e.entityPath)).toEqual(["/actions/action-1", "/pages/page-1", null]);
  });

  it("gives a push and a pull request on one branch the same subject", async () => {
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      row({ id: "a", entityType: "github_push", entityId: "p", action: "created", metadata: { repoFullName: "acme/app", branchName: "fix-geo", author: "x" } }),
      row({ id: "b", entityType: "github_pull_request", entityId: "acme/app#12", action: "created", metadata: { repoFullName: "acme/app", branchName: "fix-geo", prNumber: 12, author: "x" } }),
    ] as never);

    const { events } = await getActivityFeed(db, { viewerId: VIEWER_ID, workspaceId: WORKSPACE_ID });

    expect(events[0]!.subjectKey).toBe("github:acme/app:fix-geo");
    expect(events[1]!.subjectKey).toBe("github:acme/app:fix-geo");
  });
});
