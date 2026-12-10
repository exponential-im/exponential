import { describe, it, expect } from "vitest";
import { latestDoneGroup, orderNextActions, projectProgressPct } from "../projectStatus";

const NOW = new Date(2026, 11, 10, 15, 0);

const action = (
  id: string,
  overrides: { status?: string; dueDate?: Date | null; completedAt?: Date | null } = {},
) => ({ id, status: "ACTIVE", dueDate: null, completedAt: null, ...overrides });

const row = (
  actionId: string,
  type: string,
  changedAt: Date,
  toValue: string | null = null,
) => ({ actionId, type, toValue, changedAt });

describe("latestDoneGroup", () => {
  it("returns null when nothing is completed", () => {
    expect(latestDoneGroup([action("a")], [], NOW)).toBeNull();
  });

  it("lists the Actions completed today, newest first", () => {
    const group = latestDoneGroup(
      [
        action("early", { status: "COMPLETED", completedAt: new Date(2026, 11, 10, 7, 0) }),
        action("late", { status: "COMPLETED", completedAt: new Date(2026, 11, 10, 14, 55) }),
        action("yesterday", { status: "COMPLETED", completedAt: new Date(2026, 11, 9, 12, 0) }),
        action("open"),
      ],
      [],
      NOW,
    );
    expect(group?.isToday).toBe(true);
    expect(group?.items.map((i) => i.action.id)).toEqual(["late", "early"]);
  });

  it("falls back to the most recent day with completed Actions", () => {
    const group = latestDoneGroup(
      [
        action("mon", { status: "COMPLETED", completedAt: new Date(2026, 11, 7, 9, 0) }),
        action("older", { status: "COMPLETED", completedAt: new Date(2026, 11, 1, 9, 0) }),
      ],
      [],
      NOW,
    );
    expect(group?.isToday).toBe(false);
    expect(group?.day).toEqual(new Date(2026, 11, 7));
    expect(group?.items.map((i) => i.action.id)).toEqual(["mon"]);
  });

  it("ignores cancelled Actions and completed ones with no completion time", () => {
    const group = latestDoneGroup(
      [
        action("cancelled", { status: "CANCELLED", completedAt: new Date(2026, 11, 10, 9, 0) }),
        action("undated", { status: "COMPLETED" }),
      ],
      [],
      NOW,
    );
    expect(group).toBeNull();
  });

  it("attaches the completing row and collapses the day's other rows", () => {
    const done = row("a", "STATUS_CHANGED", new Date(2026, 11, 10, 14, 55), "DONE");
    const cancelled = row("a", "STATUS_CHANGED", new Date(2026, 11, 10, 6, 0), "CANCELLED");
    const rescheduled = row("a", "DUE_DATE_CHANGED", new Date(2026, 11, 10, 6, 30));
    const group = latestDoneGroup(
      [action("a", { status: "COMPLETED", completedAt: new Date(2026, 11, 10, 14, 55) })],
      [
        cancelled,
        done,
        rescheduled,
        row("a", "ACTION_CREATED", new Date(2026, 11, 9, 9, 0)),
        row("b", "STATUS_CHANGED", new Date(2026, 11, 10, 9, 0), "DONE"),
      ],
      NOW,
    );
    expect(group?.items[0]?.completion).toBe(done);
    expect(group?.items[0]?.otherUpdates).toEqual([rescheduled, cancelled]);
  });
});

describe("orderNextActions", () => {
  it("puts overdue first, then dated by due date, then undated in the given order", () => {
    const ordered = orderNextActions([
      action("undated-1"),
      action("submit", { dueDate: new Date(2026, 11, 18) }),
      action("overdue", { dueDate: new Date(2026, 11, 8) }),
      action("undated-2"),
      action("questions", { dueDate: new Date(2026, 11, 11) }),
    ]);
    expect(ordered.map((a) => a.id)).toEqual([
      "overdue",
      "questions",
      "submit",
      "undated-1",
      "undated-2",
    ]);
  });

  it("leaves out completed and cancelled Actions", () => {
    const ordered = orderNextActions([
      action("done", { status: "COMPLETED", dueDate: new Date(2026, 11, 9) }),
      action("cancelled", { status: "CANCELLED" }),
      action("open"),
    ]);
    expect(ordered.map((a) => a.id)).toEqual(["open"]);
  });
});

describe("projectProgressPct", () => {
  it("counts completed over the Actions that still count", () => {
    const actions = [
      ...Array.from({ length: 4 }, () => ({ status: "COMPLETED" })),
      ...Array.from({ length: 8 }, () => ({ status: "ACTIVE" })),
    ];
    expect(projectProgressPct(actions, 0)).toBe(33);
  });

  it("does not count cancelled Actions", () => {
    expect(
      projectProgressPct([{ status: "COMPLETED" }, { status: "ACTIVE" }, { status: "CANCELLED" }], 0),
    ).toBe(50);
  });

  it("uses the stored progress only when there are no Actions to count", () => {
    expect(projectProgressPct([], 40.4)).toBe(40);
    expect(projectProgressPct([{ status: "CANCELLED" }], 120)).toBe(100);
    expect(projectProgressPct([], null)).toBe(0);
  });
});
