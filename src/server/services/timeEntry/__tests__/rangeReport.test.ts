import { describe, it, expect } from "vitest";
import type { DayReportEntryInput } from "../dayReport";
import { computeRangeReport } from "../rangeReport";

const d = (day: number, h = 0, m = 0) => new Date(Date.UTC(2026, 10, day, h, m));
const boundaries = [d(28), d(29), d(30)]; // two days: 28 and 29 Nov
const now = d(30, 12);

const projectA = { id: "pA", name: "Client A", productId: null };
const projectB = { id: "pB", name: "Client B", productId: null };

function entry(
  id: string,
  start: Date,
  end: Date,
  workspaceId: string,
  project: typeof projectA,
  extra: Partial<DayReportEntryInput> = {},
): DayReportEntryInput {
  return {
    id,
    actionId: `act-${id}`,
    workspaceId,
    startedAt: start,
    endedAt: end,
    source: "claude-desktop",
    status: "CONFIRMED",
    sourceRef: null,
    note: null,
    createdByAgentId: null,
    action: {
      id: `act-${id}`,
      name: `Action ${id}`,
      projectId: project.id,
      ticketId: null,
      project,
      ticket: null,
    },
    ...extra,
  };
}

// Sunday 29 Nov: three parallel sessions 9:00–11:00 (360 session minutes,
// 120 calendar minutes), two in workspace A and one in B.
const parallel = [
  entry("a1", d(29, 9), d(29, 11), "wsA", projectA),
  entry("a2", d(29, 9), d(29, 11), "wsA", projectA),
  entry("b1", d(29, 9), d(29, 11), "wsB", projectB),
];
const saturday = [entry("a3", d(28, 14), d(28, 15), "wsA", projectA)];

describe("computeRangeReport", () => {
  it("counts each minute once across parallel sessions", () => {
    const r = computeRangeReport([...saturday, ...parallel], [], boundaries, { now });
    expect(r.days.map((x) => x.attentionMinutes)).toEqual([60, 120]);
    expect(r.days.map((x) => x.sessionMinutes)).toEqual([60, 360]);
    expect(r.attentionMinutes).toBe(180);
    expect(r.sessionMinutes).toBe(420);
  });

  it("a workspace's total is its share, and shares sum to the whole", () => {
    const all = computeRangeReport([...saturday, ...parallel], [], boundaries, { now });
    const a = computeRangeReport([...saturday, ...parallel], [], boundaries, { now, workspaceId: "wsA" });
    const b = computeRangeReport([...saturday, ...parallel], [], boundaries, { now, workspaceId: "wsB" });
    expect(a.days[1]!.attentionMinutes).toBe(80); // 2 of 3 sessions
    expect(b.days[1]!.attentionMinutes).toBe(40);
    expect(a.attentionMinutes + b.attentionMinutes).toBe(all.attentionMinutes);
    expect(a.byAction.every((x) => x.workspaceId === "wsA")).toBe(true);
    expect(a.byProject).toEqual([{ id: "pA", name: "Client A", minutes: 140 }]);
  });

  it("confirmed-only drops proposed time but still counts the days to confirm", () => {
    const rows = [...saturday, entry("p", d(29, 9), d(29, 10), "wsA", projectA, { status: "PROPOSED" })];
    const r = computeRangeReport(rows, [], boundaries, { now, confirmedOnly: true });
    expect(r.attentionMinutes).toBe(60);
    expect(r.days[1]!.proposedCount).toBe(1);
    expect(r.daysWithProposed).toBe(1);
  });

  it("splits an entry that crosses midnight between its days", () => {
    const r = computeRangeReport([entry("x", d(28, 23), d(29, 1), "wsA", projectA)], [], boundaries, { now });
    expect(r.days.map((x) => x.attentionMinutes)).toEqual([60, 60]);
  });

  it("keeps agent-run time out of calendar time", () => {
    const r = computeRangeReport(
      [entry("g", d(29, 9), d(29, 10), "wsA", projectA, { source: "agent-run" })],
      [],
      boundaries,
      { now },
    );
    expect(r.attentionMinutes).toBe(0);
    expect(r.agentRunMinutes).toBe(60);
  });

  describe("split modes", () => {
    const rows = [...saturday, ...parallel];
    const share = (opts: Parameters<typeof computeRangeReport>[3]) => {
      const a = computeRangeReport(rows, [], boundaries, { now, ...opts, workspaceId: "wsA" });
      const b = computeRangeReport(rows, [], boundaries, { now, ...opts, workspaceId: "wsB" });
      return { a: a.days[1]!.attentionMinutes, b: b.days[1]!.attentionMinutes };
    };

    it("session: evenly per entry (2 of 3 sessions to A)", () => {
      expect(share({ split: { mode: "session" } })).toEqual({ a: 80, b: 40 });
    });

    it("workspace: evenly per active workspace, whatever its session count", () => {
      expect(share({ split: { mode: "workspace" } })).toEqual({ a: 60, b: 60 });
    });

    it("primary: the primary workspace takes a minute it is active in", () => {
      expect(share({ split: { mode: "primary", primaryWorkspaceId: "wsB" } })).toEqual({ a: 0, b: 120 });
      expect(share({ split: { mode: "primary", primaryWorkspaceId: "wsA" } })).toEqual({ a: 120, b: 0 });
    });

    it("primary: minutes without the primary workspace split per workspace", () => {
      const r = computeRangeReport(
        [entry("x", d(29, 9), d(29, 10), "wsA", projectA), entry("y", d(29, 9), d(29, 10), "wsB", projectB)],
        [],
        boundaries,
        { now, workspaceId: "wsA", split: { mode: "primary", primaryWorkspaceId: "wsC" } },
      );
      expect(r.days[1]!.attentionMinutes).toBe(30);
    });

    it("every mode keeps the total and the per-action split summing to it", () => {
      for (const split of [
        { mode: "session" as const },
        { mode: "workspace" as const },
        { mode: "primary" as const, primaryWorkspaceId: "wsB" },
      ]) {
        const r = computeRangeReport(rows, [], boundaries, { now, split });
        expect(r.attentionMinutes).toBe(180);
        expect(r.byAction.reduce((sum, x) => sum + x.minutes, 0)).toBe(180);
      }
    });
  });
});
