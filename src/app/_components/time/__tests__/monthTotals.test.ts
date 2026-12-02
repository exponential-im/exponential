import { describe, it, expect } from "vitest";
import { monthTotals } from "../TimeYearView";

const day = (m: number, d: number, attention: number, proposed = 0) => ({
  dayStart: new Date(2026, m, d),
  attentionMinutes: attention,
  sessionMinutes: attention * 3,
  agentRunMinutes: 0,
  proposedCount: proposed,
  actions: [],
});

describe("monthTotals", () => {
  it("rolls days up into calendar months, counting days to confirm", () => {
    const rows = monthTotals([day(10, 29, 60, 2), day(10, 30, 30), day(11, 1, 45, 1)]);
    expect(rows).toEqual([
      { month: new Date(2026, 10, 1), attentionMinutes: 90, sessionMinutes: 270, daysToConfirm: 1 },
      { month: new Date(2026, 11, 1), attentionMinutes: 45, sessionMinutes: 135, daysToConfirm: 1 },
    ]);
  });
});
