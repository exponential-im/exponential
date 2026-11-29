/**
 * Unit tests for the activity page's people strip. Mocked Prisma — no real DB.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import { getActivityPeople } from "../activityPeople";

const WORKSPACE_ID = "ws-1";
const NOW = new Date("2026-06-17T12:00:00.000Z");

const JAMES = { id: "user-james", name: "James Farrell", image: "james.png", isAgent: false };
const ANDI = { id: "user-andi", name: "Andi Okoro", image: null, isAgent: false };
const QUIET = { id: "user-quiet", name: "Zed Quiet", image: null, isAgent: false };
const DESKTOP = { id: "shadow-1", name: "James (desktop)", image: null, isAgent: true };

describe("getActivityPeople", () => {
  let db: DeepMockProxy<PrismaClient>;

  beforeEach(() => {
    db = mockDeep<PrismaClient>();
    mockReset(db);
    // Called twice: all members (the strip) and human members (GitHub logins).
    db.workspaceUser.findMany.mockResolvedValue(
      [JAMES, ANDI, QUIET, DESKTOP].map((user) => ({ user })) as never,
    );
    db.workspaceActivityEvent.groupBy.mockResolvedValue([
      { userId: JAMES.id, _count: { _all: 4 } },
      { userId: DESKTOP.id, _count: { _all: 10 } },
      { userId: ANDI.id, _count: { _all: 6 } },
    ] as never);
    db.workspaceActivityEvent.findMany.mockResolvedValue([
      { metadata: { author: "positonic" } },
      { metadata: { author: "Positonic" } },
      { metadata: { author: "dependabot[bot]" } },
    ] as never);
    db.externalAgent.findMany.mockResolvedValue([
      {
        name: "James (desktop)",
        shadowUserId: DESKTOP.id,
        owner: { id: JAMES.id, name: JAMES.name, image: JAMES.image },
      },
    ] as never);
    db.integration.findMany.mockResolvedValue([] as never);
    db.integrationUserMapping.findMany.mockResolvedValue([] as never);
    db.user.findMany.mockResolvedValue([
      { id: JAMES.id, githubLogin: "positonic" },
    ] as never);
  });

  it("rolls an agent and a GitHub login up under their person, busiest first", async () => {
    const { people, windowDays } = await getActivityPeople(db, {
      workspaceId: WORKSPACE_ID,
      now: NOW,
    });

    expect(windowDays).toBe(7);
    expect(people.map((p) => [p.name, p.ownCount, p.totalCount])).toEqual([
      ["James Farrell", 6, 16], // 4 own + 2 GitHub, + 10 from the agent
      ["Andi Okoro", 6, 6],
      ["Zed Quiet", 0, 0],
    ]);
    expect(people[0]!.agents).toEqual([
      { id: DESKTOP.id, name: "James (desktop)", count: 10 },
    ]);
  });

  it("counts the last seven days only, and never hidden event types or page edits", async () => {
    await getActivityPeople(db, { workspaceId: WORKSPACE_ID, now: NOW });

    const call = db.workspaceActivityEvent.groupBy.mock.calls[0]![0];
    expect(call.where).toMatchObject({
      workspaceId: WORKSPACE_ID,
      createdAt: { gte: new Date("2026-06-10T12:00:00.000Z") },
      // A page may be private and the strip has no per-viewer check.
      entityType: { notIn: ["ticket_sync_run", "page"] },
    });
  });
});
