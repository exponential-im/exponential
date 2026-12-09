import { describe, expect, it } from "vitest";
import type { StatusMove } from "../deliveryFlow";
import { computeBugBacklog, computeBugFlow, statusTimelines, type BugFlowBug } from "../bugFlow";

const d = (iso: string) => new Date(iso);
/**
 * Wednesday noon. Weeks run Thursday 00:00Z to Thursday 00:00Z; the last is
 * 2026-11-26 up to 2026-12-03, the one before 2026-11-19 up to 2026-11-26.
 */
const NOW = d("2026-12-02T12:00:00Z");

const bug = (id: string, over: Partial<BugFlowBug> = {}): BugFlowBug => ({
  id,
  status: "BACKLOG",
  createdAt: d("2026-01-01T00:00:00Z"),
  completedAt: null,
  updatedAt: d("2026-01-01T00:00:00Z"),
  ...over,
});
const move = (ticketId: string, to: string, at: string): StatusMove => ({ ticketId, to, at: d(at) });

/** A cohort week old enough to count: 2026-11-05 up to 2026-11-12. */
const COHORT = "2026-11-05T00:00:00.000Z";
const cohortOf = (r: ReturnType<typeof computeBugBacklog>) =>
  r.fixCohorts.find((w) => w.weekStart.toISOString() === COHORT);

describe("computeBugBacklog: fixed within 7 days", () => {
  const created = "2026-11-06T10:00:00Z";

  it("counts a bug fixed on day 7 and not one fixed just after", () => {
    const bugs = [
      bug("onTime", { status: "DONE", createdAt: d(created), updatedAt: d("2026-11-13T10:00:00Z") }),
      bug("late", { status: "DONE", createdAt: d(created), updatedAt: d("2026-11-13T10:01:00Z") }),
      bug("open", { createdAt: d(created), updatedAt: d(created) }),
    ];
    const r = computeBugBacklog(
      bugs,
      [move("onTime", "DONE", "2026-11-13T10:00:00Z"), move("late", "DONE", "2026-11-13T10:01:00Z")],
      NOW,
    );
    expect(cohortOf(r)).toMatchObject({ opened: 3, fixedWithin7Days: 1, share: 1 / 3 });
  });

  it("does not count an archived bug as fixed, but keeps it in the cohort", () => {
    const bugs = ["a", "b", "c"].map((id) =>
      bug(id, { status: id === "a" ? "ARCHIVED" : "DEPLOYED", createdAt: d(created), updatedAt: d("2026-11-07T00:00:00Z") }),
    );
    const r = computeBugBacklog(
      bugs,
      [
        move("a", "ARCHIVED", "2026-11-07T00:00:00Z"),
        move("b", "DEPLOYED", "2026-11-07T00:00:00Z"),
        move("c", "DEPLOYED", "2026-11-07T00:00:00Z"),
      ],
      NOW,
    );
    expect(cohortOf(r)).toMatchObject({ opened: 3, fixedWithin7Days: 2 });
  });

  it("does not count a bug reopened after its fix and before day 7; does count one reopened after day 7", () => {
    const bugs = [
      bug("early", { createdAt: d(created), updatedAt: d("2026-11-09T00:00:00Z") }),
      bug("later", { createdAt: d(created), updatedAt: d("2026-11-20T00:00:00Z") }),
      bug("never", { createdAt: d(created), updatedAt: d(created) }),
    ];
    const r = computeBugBacklog(
      bugs,
      [
        move("early", "DONE", "2026-11-07T00:00:00Z"),
        move("early", "IN_PROGRESS", "2026-11-09T00:00:00Z"),
        move("later", "DONE", "2026-11-07T00:00:00Z"),
        move("later", "IN_PROGRESS", "2026-11-20T00:00:00Z"),
      ],
      NOW,
    );
    expect(cohortOf(r)).toMatchObject({ opened: 3, fixedWithin7Days: 1 });
  });

  it("leaves out weeks whose bugs are under 7 days old", () => {
    const r = computeBugBacklog([bug("a", { createdAt: d("2026-11-20T00:00:00Z") })], [], NOW);
    expect(r.youngWeeks).toBe(2);
    expect(r.fixCohorts).toHaveLength(10);
    // 2026-11-12 up to 2026-11-19 has had its 7 days; the two after it have not.
    expect(r.fixCohorts.at(-1)?.weekStart.toISOString()).toBe("2026-11-12T00:00:00.000Z");
  });

  it("shows the count but no share for a week with fewer than 3 bugs", () => {
    const bugs = ["a", "b"].map((id) =>
      bug(id, { status: "DONE", createdAt: d(created), completedAt: d("2026-11-07T00:00:00Z"), updatedAt: d("2026-11-07T00:00:00Z") }),
    );
    const r = computeBugBacklog(bugs, [], NOW);
    expect(cohortOf(r)).toMatchObject({ opened: 2, fixedWithin7Days: 2, share: null });
  });
});

describe("computeBugBacklog: open at week end", () => {
  it("ends at the headline open count, and replays closes and reopens", () => {
    const bugs = [
      bug("old-open"),
      bug("old-closed", { status: "DONE", completedAt: d("2026-02-01T00:00:00Z"), updatedAt: d("2026-02-01T00:00:00Z") }),
      // Closed in week -3, reopened in week -1: open, closed, open again.
      bug("reopened", { updatedAt: d("2026-11-27T00:00:00Z") }),
      // Created this week and still open.
      bug("new", { createdAt: d("2026-11-30T00:00:00Z"), updatedAt: d("2026-11-30T00:00:00Z") }),
      // Done with no event: closed from its completedAt on.
      bug("no-event", {
        status: "DONE",
        createdAt: d("2026-10-01T00:00:00Z"),
        completedAt: d("2026-11-21T00:00:00Z"),
        updatedAt: d("2026-11-21T00:00:00Z"),
      }),
    ];
    const moves = [
      move("reopened", "DONE", "2026-11-10T00:00:00Z"),
      move("reopened", "BACKLOG", "2026-11-27T00:00:00Z"),
    ];
    const r = computeBugBacklog(bugs, moves, NOW);
    const flow = computeBugFlow(bugs, moves, NOW);
    const open = r.openAtWeekEnd.map((w) => w.open);

    expect(open.at(-1)).toBe(flow.openNow);
    expect(open.at(-1)).toBe(3); // old-open, reopened, new
    expect(open.at(-2)).toBe(1); // week ending 2026-11-26: only old-open
    expect(open.at(-3)).toBe(2); // week ending 2026-11-19: old-open, no-event
    expect(open.at(-4)).toBe(2); // week ending 2026-11-12: reopened was closed on 11-10
    expect(open.at(-5)).toBe(3); // week ending 2026-11-05: reopened still open
    expect(r.changeVs4WeeksAgo).toBe(open.at(-1)! - open.at(-5)!);
  });

  it("has no 4-week change when the window holds fewer than 5 weeks", () => {
    const r = computeBugBacklog([bug("a")], [], NOW, 4);
    expect(r.openAtWeekEnd).toHaveLength(4);
    expect(r.changeVs4WeeksAgo).toBeNull();
    expect(computeBugBacklog([bug("a")], [], NOW, 5).changeVs4WeeksAgo).toBe(0);
  });

  it("moves a bug whose last event disagrees with its status to that status", () => {
    const b = bug("a", { status: "ARCHIVED", updatedAt: d("2026-11-20T00:00:00Z") });
    const steps = statusTimelines([b], [move("a", "DONE", "2026-11-10T00:00:00Z")]).get("a");
    expect(steps?.map((s) => s.status)).toEqual(["DONE", "ARCHIVED"]);
  });
});
