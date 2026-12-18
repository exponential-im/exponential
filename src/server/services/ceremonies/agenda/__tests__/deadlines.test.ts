import { describe, expect, it } from "vitest";
import type { Ceremony, CeremonyOccurrence, PrismaClient } from "@prisma/client";
import { mockDeep } from "vitest-mock-extended";
import { deadlinesSection, nextMeetingStart } from "../sections/deadlines";
import { getSectionModule } from "../sections";
import type { SectionContext } from "../types";

// Generated Wednesday morning for a Thursday meeting; the next one is a week later.
const now = new Date("2026-12-09T10:00:00Z");
const meeting = new Date("2026-12-10T15:00:00Z");
const nextMeeting = new Date("2026-12-17T15:00:00Z");
const section = { key: "due", type: "deadlines", title: "Deadlines" };

function ctx(db: PrismaClient, over: Partial<SectionContext> = {}): SectionContext {
  return {
    db,
    workspaceId: "ws-1",
    ceremony: { id: "cer-1", workspaceId: "ws-1", productId: null, teamId: null, timezone: "Europe/Madrid" } as Ceremony,
    occurrence: { id: "occ-1", ceremonyId: "cer-1", scheduledStart: meeting } as CeremonyOccurrence,
    previousOccurrence: null,
    participantUserIds: [],
    projectIds: ["p-bid", "p-gtm"],
    now,
    workspacePath: "/w/syntrofi",
    ...over,
  };
}

describe("nextMeetingStart", () => {
  it("is the next occurrence that is not skipped", async () => {
    const db = mockDeep<PrismaClient>();
    db.ceremonyOccurrence.findFirst.mockResolvedValue({ scheduledStart: nextMeeting } as never);
    expect(await nextMeetingStart(ctx(db))).toEqual(nextMeeting);
    expect(db.ceremonyOccurrence.findFirst.mock.calls[0]![0]!.where).toEqual({
      ceremonyId: "cer-1",
      scheduledStart: { gt: meeting },
      status: { not: "SKIPPED" },
    });
  });

  it("falls back to a week after this occurrence when none is on the calendar", async () => {
    const db = mockDeep<PrismaClient>();
    db.ceremonyOccurrence.findFirst.mockResolvedValue(null);
    expect(await nextMeetingStart(ctx(db))).toEqual(nextMeeting);
  });
});

describe("deadlines section", () => {
  it("is registered", () => {
    expect(getSectionModule("deadlines")).toBe(deadlinesSection);
  });

  it("lists nothing and runs no query for a ceremony scoped to nothing", async () => {
    const db = mockDeep<PrismaClient>();
    expect(await deadlinesSection.run(ctx(db, { projectIds: [] }), section)).toEqual([]);
    expect(db.action.findMany).not.toHaveBeenCalled();
    expect(db.project.findMany).not.toHaveBeenCalled();
  });

  it("lists action due dates and project end and review dates before the next meeting, soonest first", async () => {
    const db = mockDeep<PrismaClient>();
    db.ceremonyOccurrence.findFirst.mockResolvedValue({ scheduledStart: nextMeeting } as never);
    db.action.findMany.mockResolvedValue([
      {
        id: "a-1",
        name: "<p>Send the concept note</p>",
        dueDate: new Date("2026-12-11T17:00:00Z"),
        project: { id: "p-bid", name: "Start Network bid", goals: [{ id: 3, title: "New customers" }] },
        assignees: [{ user: { name: "Andi" } }, { user: { name: "James" } }],
      },
      {
        id: "a-2",
        name: "Book the call",
        dueDate: new Date("2026-12-16T09:00:00Z"),
        project: { id: "p-gtm", name: "GTM", goals: [] },
        assignees: [],
      },
    ] as never);
    db.project.findMany.mockResolvedValue([
      {
        id: "p-bid",
        name: "Start Network bid",
        slug: "start-network-bid",
        endDate: new Date("2026-12-15T00:00:00Z"),
        reviewDate: new Date("2026-12-10T09:00:00Z"),
        workspace: { slug: "syntrofi" },
        dri: { name: "James" },
        goals: [{ id: 3, title: "New customers" }],
      },
    ] as never);

    const items = await deadlinesSection.run(ctx(db), section);

    const window = { gte: now, lt: nextMeeting };
    const scope = { workspaceId: "ws-1", OR: [{ id: { in: ["p-bid", "p-gtm"] } }] };
    expect(db.action.findMany.mock.calls[0]![0]!.where).toEqual({
      status: "ACTIVE",
      dueDate: window,
      project: { AND: [scope, { status: "ACTIVE" }] },
    });
    expect(db.project.findMany.mock.calls[0]![0]!.where).toEqual({
      AND: [scope, { status: "ACTIVE" }, { OR: [{ endDate: window }, { reviewDate: window }] }],
    });

    expect(items.map((i) => [i.id, i.title, i.detail, i.order])).toEqual([
      ["due:project:p-bid:review", "Start Network bid review", "review Thu 10 Dec · DRI James", 0],
      ["due:action:a-1", "Send the concept note", "due Fri 11 Dec · Start Network bid · Andi, James", 1],
      ["due:project:p-bid:end", "Start Network bid ends", "ends Tue 15 Dec · DRI James", 2],
      ["due:action:a-2", "Book the call", "due Wed 16 Dec · GTM · unassigned", 3],
    ]);
    expect(items[1]).toMatchObject({ refType: "action", refId: "a-1", href: "/w/syntrofi/actions/a-1", goalId: 3, owner: "Andi, James" });
    expect(items[0]).toMatchObject({ refType: "project", refId: "p-bid", href: "/w/syntrofi/projects/start-network-bid-p-bid", owner: "James" });
  });

  it("lists nothing when the next meeting is already past the generation time", async () => {
    const db = mockDeep<PrismaClient>();
    db.ceremonyOccurrence.findFirst.mockResolvedValue({ scheduledStart: new Date("2026-12-01T00:00:00Z") } as never);
    expect(await deadlinesSection.run(ctx(db), section)).toEqual([]);
    expect(db.action.findMany).not.toHaveBeenCalled();
  });
});
