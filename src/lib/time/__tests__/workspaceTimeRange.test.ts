import { describe, it, expect } from "vitest";
import {
  parseWorkspaceTimeRangeParams,
  workspaceTimePersonHref,
  workspaceTimeRange,
  workspaceTimeRangeLabel,
} from "../workspaceTimeRange";

// Wednesday 2 Dec 2026, local time.
const now = new Date(2026, 11, 2, 15, 30);
const local = (m: number, day: number) => new Date(2026, m, day);

describe("workspaceTimeRange", () => {
  it("runs weeks Monday to Monday, as /time does", () => {
    expect(workspaceTimeRange("this-week", now)).toEqual({ start: local(10, 30), end: local(11, 7) });
    expect(workspaceTimeRange("last-week", now)).toEqual({ start: local(10, 23), end: local(10, 30) });
  });

  it("runs months from the 1st to the next month's 1st", () => {
    expect(workspaceTimeRange("this-month", now)).toEqual({ start: local(11, 1), end: new Date(2027, 0, 1) });
    expect(workspaceTimeRange("last-month", now)).toEqual({ start: local(10, 1), end: local(11, 1) });
  });

  it("labels the first and last day shown", () => {
    expect(workspaceTimeRangeLabel(workspaceTimeRange("this-week", now))).toBe("Nov 30 – Dec 6");
  });
});

describe("workspaceTimePersonHref", () => {
  const range = workspaceTimeRange("last-week", now);

  it("links by handle when the person has one, by id otherwise", () => {
    expect(workspaceTimePersonHref("clear", { userId: "u1", handle: "james" })).toBe("/w/clear/time/james");
    expect(workspaceTimePersonHref("clear", { userId: "cmabc123", handle: null })).toBe("/w/clear/time/cmabc123");
  });

  it("carries the range as inclusive first and last days, which parse back", () => {
    const href = workspaceTimePersonHref("clear", { userId: "u1", handle: "james" }, range);
    expect(href).toBe("/w/clear/time/james?from=2026-11-23&to=2026-11-29");
    const params = new URL(href, "https://x.test").searchParams;
    expect(parseWorkspaceTimeRangeParams(params.get("from"), params.get("to"))).toEqual([
      local(10, 23),
      local(10, 29),
    ]);
  });
});

describe("parseWorkspaceTimeRangeParams", () => {
  it("ignores a missing, malformed or backwards range", () => {
    expect(parseWorkspaceTimeRangeParams(null, "2026-11-29")).toBeNull();
    expect(parseWorkspaceTimeRangeParams("2026-11-xx", "2026-11-29")).toBeNull();
    expect(parseWorkspaceTimeRangeParams("2026-11-29", "2026-11-23")).toBeNull();
  });
});
