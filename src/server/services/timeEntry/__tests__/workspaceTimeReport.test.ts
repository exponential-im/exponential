import { describe, it, expect } from "vitest";
import type { DayReportEntryInput } from "../dayReport";
import { computeRangeReport } from "../rangeReport";
import { computeWorkspaceTimeReport, TOP_PROJECTS } from "../workspaceTimeReport";

const d = (day: number, h = 0, m = 0) => new Date(Date.UTC(2026, 10, day, h, m));
const boundaries = [d(28), d(29), d(30)]; // 28 and 29 Nov
const now = d(30, 12);
const WS = "ws-team";
const OTHER = "ws-other";

const ana = { id: "u-ana", name: "Ana", image: null, handle: "ana" };
const ben = { id: "u-ben", name: "Ben", image: "https://img/ben", handle: null };
const cy = { id: "u-cy", name: "Cy", image: null, handle: null };

function project(id: string) {
  return { id, name: `Project ${id}`, productId: null };
}

let seq = 0;
function entry(
  userId: string,
  start: Date,
  end: Date | null,
  workspaceId: string,
  extra: Partial<DayReportEntryInput> & { projectId?: string | null } = {},
): DayReportEntryInput & { userId: string } {
  const id = `e${++seq}`;
  const p = extra.projectId === undefined ? project("p1") : extra.projectId ? project(extra.projectId) : null;
  return {
    id,
    userId,
    actionId: `act-${id}`,
    workspaceId,
    startedAt: start,
    endedAt: end,
    source: "claude-desktop",
    status: "CONFIRMED",
    sourceRef: null,
    note: null,
    createdByAgentId: null,
    action: { id: `act-${id}`, name: `Action ${id}`, projectId: p?.id ?? null, ticketId: null, project: p, ticket: null },
    ...extra,
  };
}

function report(rows: Array<DayReportEntryInput & { userId: string }>, users = [ana, ben, cy], memberCount = 5) {
  return computeWorkspaceTimeReport({ workspaceId: WS, rows, products: [], users, boundaries, memberCount, now });
}

describe("computeWorkspaceTimeReport", () => {
  it("gives each person the number their own /time shows for this workspace", () => {
    const anaRows = [
      entry(ana.id, d(28, 9), d(28, 11), WS),
      // parallel with the first hour above, in another workspace: split
      entry(ana.id, d(28, 9), d(28, 10), OTHER),
      entry(ana.id, d(29, 14), d(29, 14, 30), WS),
    ];
    const r = report(anaRows);
    const own = computeRangeReport(anaRows, [], boundaries, { workspaceId: WS, now });

    expect(r.people).toHaveLength(1);
    expect(r.people[0]).toMatchObject({
      userId: ana.id,
      handle: "ana",
      minutes: own.attentionMinutes,
      sessionMinutes: own.sessionMinutes,
    });
    // 2h + 30m in the workspace, less the half of 09–10 shared with OTHER.
    expect(r.people[0]?.minutes).toBe(120 - 30 + 30);
    expect(r.minutes).toBe(r.people[0]?.minutes);
  });

  it("keeps out people whose time here is nothing, and sorts by time", () => {
    const r = report([
      entry(ana.id, d(28, 9), d(28, 10), WS),
      entry(ben.id, d(28, 9), d(28, 12), WS),
      entry(cy.id, d(28, 9), d(28, 12), OTHER),
    ]);
    expect(r.people.map((p) => p.name)).toEqual(["Ben", "Ana"]);
    expect(r.memberCount).toBe(5);
  });

  it("splits proposed time out of the confirmed figure and counts days to confirm", () => {
    const r = report([
      entry(ana.id, d(28, 9), d(28, 10), WS),
      entry(ana.id, d(29, 9), d(29, 9, 45), WS, { status: "PROPOSED" }),
    ]);
    expect(r.people[0]).toMatchObject({ minutes: 105, confirmedMinutes: 60, daysWithProposed: 1 });
    expect(r).toMatchObject({ minutes: 105, confirmedMinutes: 60, proposedMinutes: 45 });
  });

  it("never lets one person's proposal elsewhere cancel a teammate's pending time", () => {
    const r = report([
      // Ana: confirmed here, overlapping a proposal in another workspace
      entry(ana.id, d(28, 9), d(28, 10), WS),
      entry(ana.id, d(28, 9), d(28, 10), OTHER, { status: "PROPOSED" }),
      // Ben: an hour proposed here
      entry(ben.id, d(28, 9), d(28, 10), WS, { status: "PROPOSED" }),
    ]);
    const anaRow = r.people.find((p) => p.userId === ana.id);
    expect(anaRow).toMatchObject({ minutes: 30, confirmedMinutes: 30 });
    expect(r).toMatchObject({ minutes: 90, confirmedMinutes: 30, proposedMinutes: 60 });
  });

  it("gives no row to someone whose only time here is agent-run, but counts it", () => {
    const r = report([
      entry(ana.id, d(28, 9), d(28, 10), WS),
      entry(ben.id, d(28, 13), d(28, 14), WS, { source: "agent-run" }),
    ]);
    expect(r.people.map((p) => p.name)).toEqual(["Ana"]);
    expect(r.agentRunMinutes).toBe(60);
  });

  it("keeps agent-run time beside the total, never in it", () => {
    const r = report([
      entry(ana.id, d(28, 9), d(28, 10), WS),
      entry(ana.id, d(28, 13), d(28, 15), WS, { source: "agent-run" }),
    ]);
    expect(r.minutes).toBe(60);
    expect(r.agentRunMinutes).toBe(120);
    expect(r.people[0]?.agentRunMinutes).toBe(120);
  });

  it("sums the team's Projects and keeps the largest", () => {
    const rows = [
      entry(ana.id, d(28, 9), d(28, 10), WS, { projectId: "p1" }),
      entry(ben.id, d(28, 9), d(28, 11), WS, { projectId: "p1" }),
      entry(ben.id, d(28, 13), d(28, 14), WS, { projectId: null }),
      ...Array.from({ length: TOP_PROJECTS + 2 }, (_, i) =>
        entry(cy.id, d(29, i), d(29, i, 10), WS, { projectId: `x${i}` }),
      ),
    ];
    const r = report(rows);
    expect(r.projects[0]).toEqual({ id: "p1", name: "Project p1", minutes: 180 });
    expect(r.projects[1]).toEqual({ id: null, name: null, minutes: 60 });
    expect(r.projects).toHaveLength(TOP_PROJECTS);
  });

  it("dates a person's latest entry in this workspace within the range", () => {
    const r = report([
      entry(ana.id, d(28, 9), d(28, 10), WS),
      entry(ana.id, d(29, 8), d(29, 9), WS),
      entry(ana.id, d(29, 20), d(29, 21), OTHER),
    ]);
    expect(r.people[0]?.lastLoggedAt).toEqual(d(29, 8));
  });

  it("counts someone no longer a member in the denominator, so N never exceeds M", () => {
    const former = { ...cy, isMember: false };
    const r = report(
      [entry(ana.id, d(28, 9), d(28, 10), WS), entry(cy.id, d(28, 9), d(28, 10), WS)],
      [ana, former],
      1,
    );
    expect(r.people).toHaveLength(2);
    expect(r.memberCount).toBe(2);
  });

  it("is empty, with the member count, when nobody logged time", () => {
    expect(report([], [], 3)).toMatchObject({ minutes: 0, people: [], projects: [], memberCount: 3 });
  });
});
