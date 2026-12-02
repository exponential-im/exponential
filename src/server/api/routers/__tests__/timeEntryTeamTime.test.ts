/**
 * Router tests for Team time (`/w/<slug>/time`): the `timeEntry.workspaceReport`
 * and `timeEntry.member*` procedures.
 *
 * - only a workspace owner or admin may call them; a member, viewer or
 *   outsider is FORBIDDEN;
 * - the person is named by user id or Person page handle, and must belong to
 *   the workspace or have time in it — anyone else is NOT_FOUND;
 * - what is read for them is always this workspace's entries, and their
 *   range report never reveals other workspaces.
 *
 * Mocked Prisma only (CLAUDE.md "Test database safety").
 */


import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

vi.hoisted(() => {
  process.env.OPENAI_API_KEY ??= "sk-test-dummy";
  process.env.AUTH_SECRET ??= "test-secret-for-unit-tests";
  process.env.SKIP_ENV_VALIDATION ??= "true";
  process.env.NODE_ENV ??= "test";
  process.env.GOOGLE_CLIENT_ID ??= "test";
  process.env.GOOGLE_CLIENT_SECRET ??= "test";
  process.env.MASTRA_API_URL ??= "http://localhost:4111";
  process.env.AUTH_DISCORD_ID ??= "test";
  process.env.AUTH_DISCORD_SECRET ??= "test";
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.DATABASE_ENCRYPTION_KEY ??= "0".repeat(64);
});

vi.mock("openai", () => ({
  default: class MockOpenAI {
    constructor(_opts?: unknown) {
      // intentionally empty
    }
  },
}));

vi.mock("next-auth", () => ({
  default: () => ({ auth: () => null, handlers: {}, signIn: vi.fn(), signOut: vi.fn() }),
}));
vi.mock("next-auth/providers/discord", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/google", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/notion", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/postmark", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/microsoft-entra-id", () => ({ default: vi.fn() }));

vi.mock("~/server/auth", () => ({
  auth: () => null,
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("~/server/services/activity/recordActivity", () => ({
  recordActivity: vi.fn().mockResolvedValue(true),
}));

const dbHolder: { current: DeepMockProxy<PrismaClient> | null } = { current: null };
function getDbMock(): DeepMockProxy<PrismaClient> {
  if (!dbHolder.current) dbHolder.current = mockDeep<PrismaClient>();
  return dbHolder.current;
}
vi.mock("~/server/db", () => {
  const proxy = new Proxy(
    {},
    {
      get(_t, prop) {
        const m = getDbMock() as unknown as Record<string | symbol, unknown>;
        return m[prop as string];
      },
    },
  );
  return { db: proxy };
});

import { createMockCaller } from "~/test/trpc-helpers";

const ADMIN_ID = "admin-1";
const SUBJECT_ID = "subject-1";
const WS_ID = "ws-1";
const OTHER_WS_ID = "ws-2";

const d = (day: number, h = 0) => new Date(Date.UTC(2026, 10, day, h));
// One day, 30 Nov (UTC midnights), given as `rangeReport` takes a range.
const RANGE = { from: "2026-11-30", to: "2026-11-30", timeZone: "UTC" };

function callerAs(db: DeepMockProxy<PrismaClient>, userId = ADMIN_ID) {
  return createMockCaller({ userId, db: db as unknown as PrismaClient });
}

function arrangeRole(db: DeepMockProxy<PrismaClient>, role: string | null) {
  db.workspaceUser.findUnique.mockResolvedValue(
    role ? ({ role, workspaceId: WS_ID } as never) : null,
  );
  db.teamUser.findFirst.mockResolvedValue(null);
}

/** `person` resolves (handle → id) and belongs to the workspace. */
function arrangeSubject(db: DeepMockProxy<PrismaClient>, found = true) {
  db.user.findMany.mockResolvedValue([{ id: SUBJECT_ID }] as never);
  db.user.findFirst.mockResolvedValue(
    found
      ? ({ id: SUBJECT_ID, name: "Sam", image: null, handle: "sam" } as never)
      : null,
  );
}

function rangeRow(id: string, workspaceId: string, startHour: number, endHour: number) {
  return {
    id,
    userId: SUBJECT_ID,
    actionId: `act-${id}`,
    workspaceId,
    startedAt: d(30, startHour),
    endedAt: d(30, endHour),
    source: "claude-desktop",
    status: "CONFIRMED",
    sourceRef: null,
    note: null,
    createdByAgentId: null,
    action: {
      id: `act-${id}`,
      name: `Action ${id}`,
      projectId: null,
      ticketId: null,
      project: null,
      ticket: null,
    },
  };
}

describe("Team time — owners and admins only", () => {
  let db: DeepMockProxy<PrismaClient>;
  beforeEach(() => {
    db = getDbMock();
    mockReset(db);
  });

  for (const role of ["member", "viewer", "guest", null]) {
    it(`refuses ${role ?? "a non-member"} on every procedure`, async () => {
      arrangeRole(db, role);
      arrangeSubject(db);
      const caller = callerAs(db);
      await expect(
        caller.timeEntry.workspaceReport({ workspaceId: WS_ID, ...RANGE }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.timeEntry.memberProfile({ workspaceId: WS_ID, person: "sam" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.timeEntry.memberListByDateRange({
          workspaceId: WS_ID,
          person: "sam",
          startDate: d(30),
          endDate: d(31),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.timeEntry.memberDayReport({ workspaceId: WS_ID, person: "sam", date: d(30) }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.timeEntry.memberRangeReport({ workspaceId: WS_ID, person: "sam", ...RANGE }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(db.timeEntry.findMany).not.toHaveBeenCalled();
    });
  }

  it("refuses a range over the cap before reading anything", async () => {
    arrangeRole(db, "owner");
    await expect(
      callerAs(db).timeEntry.workspaceReport({
        workspaceId: WS_ID,
        from: "2000-01-01",
        to: "2026-11-30",
        timeZone: "UTC",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(db.timeEntry.findMany).not.toHaveBeenCalled();
  });

  for (const role of ["owner", "admin"]) {
    it(`lets ${role} read the team report`, async () => {
      arrangeRole(db, role);
      db.timeEntry.findMany.mockResolvedValue([]);
      db.workspaceUser.count.mockResolvedValue(4);

      const report = await callerAs(db).timeEntry.workspaceReport({
        workspaceId: WS_ID,
        ...RANGE,
      });

      expect(report).toMatchObject({ minutes: 0, memberCount: 4, people: [] });
      expect(db.timeEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workspaceId: WS_ID }),
          distinct: ["userId"],
        }),
      );
    });
  }
});

describe("Team time — the person", () => {
  let db: DeepMockProxy<PrismaClient>;
  beforeEach(() => {
    db = getDbMock();
    mockReset(db);
    arrangeRole(db, "admin");
  });

  it("resolves a handle and requires them to belong to the workspace or have time in it", async () => {
    arrangeSubject(db);
    const profile = await callerAs(db).timeEntry.memberProfile({ workspaceId: WS_ID, person: "sam" });

    expect(profile).toEqual({ id: SUBJECT_ID, name: "Sam", image: null, handle: "sam" });
    expect(db.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: SUBJECT_ID,
          OR: [
            { workspaceMemberships: { some: { workspaceId: WS_ID } } },
            { timeEntries: { some: { workspaceId: WS_ID } } },
          ],
        },
      }),
    );
  });

  it("is NOT_FOUND for someone with no tie to the workspace", async () => {
    arrangeSubject(db, false);
    await expect(
      callerAs(db).timeEntry.memberListByDateRange({
        workspaceId: WS_ID,
        person: "stranger",
        startDate: d(30),
        endDate: d(31),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(db.timeEntry.findMany).not.toHaveBeenCalled();
  });

  it("lists only the person's entries in this workspace", async () => {
    arrangeSubject(db);
    db.timeEntry.findMany.mockResolvedValue([]);

    await callerAs(db).timeEntry.memberListByDateRange({
      workspaceId: WS_ID,
      person: "sam",
      startDate: d(30),
      endDate: d(31),
    });

    expect(db.timeEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: SUBJECT_ID, workspaceId: WS_ID }),
      }),
    );
  });

  it("reads the person's day in this workspace only", async () => {
    arrangeSubject(db);
    db.timeEntry.findMany.mockResolvedValue([]);
    db.product.findMany.mockResolvedValue([]);

    await callerAs(db).timeEntry.memberDayReport({ workspaceId: WS_ID, person: "sam", date: d(30) });

    expect(db.timeEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: SUBJECT_ID, workspaceId: WS_ID }),
      }),
    );
  });

  it("gives this workspace's share of the range and nothing about other workspaces", async () => {
    arrangeSubject(db);
    // 09–10 in this workspace, 09–11 in another: the shared hour is split.
    db.timeEntry.findMany.mockResolvedValue([
      rangeRow("a", WS_ID, 9, 10),
      rangeRow("b", OTHER_WS_ID, 9, 11),
    ] as never);
    db.product.findMany.mockResolvedValue([]);

    const report = await callerAs(db).timeEntry.memberRangeReport({
      workspaceId: WS_ID,
      person: "sam",
      ...RANGE,
      split: { mode: "primary" },
    });

    expect(report.byWorkspace.map((w) => w.workspaceId)).toEqual([WS_ID]);
    expect(report.byAction.map((a) => a.actionId)).toEqual(["act-a"]);
    // "Primary" can only mean this workspace: it takes the shared hour whole.
    expect(report.split).toEqual({ mode: "primary", primaryWorkspaceId: WS_ID });
    expect(report.attentionMinutes).toBe(60);
  });
});
