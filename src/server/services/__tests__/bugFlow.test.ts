import { describe, expect, it } from "vitest";
import type { StatusMove } from "../deliveryFlow";
import {
  bugCloses,
  bugsWithLabel,
  closedAtFromEvents,
  computeBugBacklog,
  computeBugFlow,
  isBeforeLabel,
  type BugFlowBug,
} from "../bugFlow";

const d = (iso: string) => new Date(iso);
/** Wednesday noon. The 12-week window is 2026-09-10 00:00Z up to 2026-12-03 00:00Z. */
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

describe("closedAtFromEvents", () => {
  it("keeps the first close after the last reopen", () => {
    const closed = closedAtFromEvents([
      move("a", "DONE", "2026-11-01T10:00:00Z"),
      move("a", "IN_PROGRESS", "2026-11-05T10:00:00Z"),
      move("a", "DONE", "2026-11-20T10:00:00Z"),
      move("a", "DEPLOYED", "2026-11-21T10:00:00Z"),
    ]);
    expect(closed.get("a")).toEqual(d("2026-11-20T10:00:00Z"));
  });

  it("forgets a close when the bug is reopened and stays open", () => {
    const closed = closedAtFromEvents([
      move("a", "DONE", "2026-11-01T10:00:00Z"),
      move("a", "BACKLOG", "2026-11-05T10:00:00Z"),
    ]);
    expect(closed.has("a")).toBe(false);
  });

  it("counts a move into ARCHIVED as a close, and keeps an earlier fix time", () => {
    const closed = closedAtFromEvents([
      move("a", "ARCHIVED", "2026-11-03T10:00:00Z"),
      move("b", "DONE", "2026-11-04T10:00:00Z"),
      move("b", "ARCHIVED", "2026-11-09T10:00:00Z"),
    ]);
    expect(closed.get("a")).toEqual(d("2026-11-03T10:00:00Z"));
    expect(closed.get("b")).toEqual(d("2026-11-04T10:00:00Z"));
  });
});

describe("bugCloses", () => {
  it("dates a closed bug with no status event by completedAt, then by the last save", () => {
    const closes = bugCloses(
      [
        bug("a", { status: "DONE", completedAt: d("2026-11-10T00:00:00Z"), updatedAt: d("2026-11-30T00:00:00Z") }),
        bug("b", { status: "ARCHIVED", updatedAt: d("2026-11-12T00:00:00Z") }),
      ],
      [],
    );
    expect(closes.get("a")).toEqual({ at: d("2026-11-10T00:00:00Z"), byEvent: false });
    expect(closes.get("b")).toEqual({ at: d("2026-11-12T00:00:00Z"), byEvent: false });
  });

  it("lets the current status decide: an open bug has no close, whatever the log says", () => {
    const closes = bugCloses(
      [bug("a", { status: "IN_PROGRESS" })],
      [move("a", "DONE", "2026-11-01T10:00:00Z")],
    );
    expect(closes.has("a")).toBe(false);
  });
});

describe("computeBugFlow", () => {
  it("is empty, with 12 zero weeks, when there are no bugs", () => {
    const flow = computeBugFlow([], [], NOW);
    expect(flow.totalBugs).toBe(0);
    expect(flow.openNow).toBe(0);
    expect(flow.weekly).toHaveLength(12);
    expect(flow.weekly.every((w) => w.opened === 0 && w.closed === 0)).toBe(true);
  });

  it("counts open bugs by current status: DONE, DEPLOYED and ARCHIVED are not open", () => {
    const flow = computeBugFlow(
      ["BACKLOG", "IN_PROGRESS", "QA", "BLOCKED", "DONE", "DEPLOYED", "ARCHIVED"].map((status, i) =>
        bug(`b${i}`, { status }),
      ),
      [],
      NOW,
    );
    expect(flow.totalBugs).toBe(7);
    expect(flow.openNow).toBe(4);
  });

  it("orders weeks oldest first and marks only the last one as partial", () => {
    const flow = computeBugFlow([bug("a")], [], NOW);
    expect(flow.weekly[0]!.weekStart).toEqual(d("2026-09-10T00:00:00Z"));
    expect(flow.weekly[11]!.weekStart).toEqual(d("2026-11-26T00:00:00Z"));
    expect(flow.weekly.map((w) => w.partial)).toEqual([...Array<boolean>(11).fill(false), true]);
  });

  it("puts a bug on the right side of each week edge", () => {
    const flow = computeBugFlow(
      [
        // One millisecond before the window: not counted.
        bug("before", { createdAt: d("2026-09-09T23:59:59.999Z") }),
        // First instant of the window: week 0.
        bug("first", { createdAt: d("2026-09-10T00:00:00Z") }),
        // Last instant of week 10, first instant of week 11.
        bug("w10", { createdAt: d("2026-11-25T23:59:59.999Z") }),
        bug("w11", { createdAt: d("2026-11-26T00:00:00Z") }),
        // Later today still counts; tomorrow does not.
        bug("today", { createdAt: d("2026-12-02T23:59:59.999Z") }),
        bug("tomorrow", { createdAt: d("2026-12-03T00:00:00Z") }),
      ],
      [],
      NOW,
    );
    expect(flow.weekly.map((w) => w.opened)).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]);
    expect(flow.openedInWindow).toBe(4);
  });

  it("counts a reopened bug as open again, and its later close once", () => {
    const reopenedOpen = bug("open-again", { status: "IN_PROGRESS", createdAt: d("2026-10-01T00:00:00Z") });
    const reopenedClosed = bug("closed-again", { status: "DONE", createdAt: d("2026-10-01T00:00:00Z") });
    const flow = computeBugFlow(
      [reopenedOpen, reopenedClosed],
      [
        move("open-again", "DONE", "2026-10-10T10:00:00Z"),
        move("open-again", "IN_PROGRESS", "2026-10-20T10:00:00Z"),
        move("closed-again", "DONE", "2026-10-10T10:00:00Z"),
        move("closed-again", "IN_PROGRESS", "2026-10-20T10:00:00Z"),
        move("closed-again", "DONE", "2026-11-27T10:00:00Z"),
      ],
      NOW,
    );
    expect(flow.openNow).toBe(1);
    expect(flow.closedInWindow).toBe(1);
    // Only the close that stands, in the last week; nothing for 10 October.
    expect(flow.weekly.map((w) => w.closed)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  });

  it("counts an archived bug as closed", () => {
    const flow = computeBugFlow(
      [bug("a", { status: "ARCHIVED" })],
      [move("a", "ARCHIVED", "2026-11-27T10:00:00Z")],
      NOW,
    );
    expect(flow.openNow).toBe(0);
    expect(flow.closedInWindow).toBe(1);
    expect(flow.closedByFallback).toBe(0);
  });

  it("says how many closes had no status event, and ignores closes outside the window", () => {
    const flow = computeBugFlow(
      [
        bug("event", { status: "DONE" }),
        bug("column", { status: "DONE", completedAt: d("2026-11-27T00:00:00Z"), updatedAt: d("2026-12-01T00:00:00Z") }),
        bug("save", { status: "DEPLOYED", updatedAt: d("2026-11-28T00:00:00Z") }),
        // Edited in the window, closed long before it.
        bug("old", { status: "DONE", completedAt: d("2026-01-05T00:00:00Z"), updatedAt: d("2026-12-01T00:00:00Z") }),
      ],
      [move("event", "DONE", "2026-11-27T10:00:00Z")],
      NOW,
    );
    expect(flow.closedInWindow).toBe(3);
    expect(flow.closedByFallback).toBe(2);
  });
});

describe("label filter", () => {
  const LABEL = { id: "prod-bug", name: "prod-bug", createdAt: d("2026-11-01T00:00:00Z") };

  it("bugsWithLabel keeps only the bugs that carry the label, and every bug without one", () => {
    const bugs = [
      bug("a", { labelIds: ["prod-bug", "ui"] }),
      bug("b", { labelIds: ["ui"] }),
      bug("c"),
    ];
    expect(bugsWithLabel(bugs, "prod-bug").map((b) => b.id)).toEqual(["a"]);
    expect(bugsWithLabel(bugs, null)).toHaveLength(3);
    expect(bugsWithLabel(bugs, undefined)).toHaveLength(3);
  });

  it("computeBugFlow counts only labelled bugs in the headline and the weeks", () => {
    const bugs = [
      bug("labelled-open", { labelIds: ["prod-bug"], createdAt: d("2026-11-27T00:00:00Z") }),
      bug("labelled-closed", {
        labelIds: ["prod-bug"],
        status: "DONE",
        createdAt: d("2026-11-20T00:00:00Z"),
        completedAt: d("2026-11-28T00:00:00Z"),
        updatedAt: d("2026-11-28T00:00:00Z"),
      }),
      bug("other-open", { createdAt: d("2026-11-27T00:00:00Z") }),
      bug("other-closed", {
        status: "DONE",
        createdAt: d("2026-11-27T00:00:00Z"),
        completedAt: d("2026-11-28T00:00:00Z"),
        updatedAt: d("2026-11-28T00:00:00Z"),
      }),
    ];
    const flow = computeBugFlow(bugs, [], NOW, 12, LABEL);
    expect(flow).toMatchObject({
      totalBugs: 2,
      openNow: 1,
      openedInWindow: 2,
      closedInWindow: 1,
      label: LABEL,
    });
    expect(flow.weekly.at(-1)).toMatchObject({ opened: 1, closed: 1 });
  });

  it("marks the weeks that start before the label was created, and none without a label", () => {
    const flow = computeBugFlow([bug("a", { labelIds: ["prod-bug"] })], [], NOW, 12, LABEL);
    const marked = flow.weekly.filter((w) => w.beforeLabel).map((w) => w.weekStart.toISOString());
    // Weeks start on Thursdays from 2026-09-10; the one from 2026-10-29 holds 2026-11-01.
    expect(marked.at(-1)).toBe("2026-10-29T00:00:00.000Z");
    expect(marked).toHaveLength(8);
    expect(isBeforeLabel(d("2026-11-05T00:00:00Z"), LABEL)).toBe(false);
    expect(computeBugFlow([bug("a")], [], NOW).weekly.some((w) => w.beforeLabel)).toBe(false);
  });

  it("marks the same weeks on the open-bug line and the 7-day share", () => {
    const backlog = computeBugBacklog([bug("a", { labelIds: ["prod-bug"] })], [], NOW, 12, LABEL);
    expect(backlog.openAtWeekEnd.filter((w) => w.beforeLabel)).toHaveLength(8);
    // The share chart holds the 10 weeks old enough; the first 8 start before the label.
    expect(backlog.fixCohorts.map((w) => w.beforeLabel)).toEqual([
      ...Array<boolean>(8).fill(true),
      false,
      false,
    ]);
    expect(computeBugBacklog([bug("a")], [], NOW).openAtWeekEnd.some((w) => w.beforeLabel)).toBe(false);
  });
});
