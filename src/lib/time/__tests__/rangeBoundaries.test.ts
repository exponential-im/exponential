import { describe, it, expect } from "vitest";
import { formatMinutes, isValidTimeZone, rangeDayCount, zonedDayBoundaries } from "../rangeBoundaries";

describe("zonedDayBoundaries", () => {
  it("returns local midnights, one per day plus the end of the last day", () => {
    const b = zonedDayBoundaries("2026-11-01", "2026-11-30", "Europe/Berlin");
    expect(b).toHaveLength(31);
    expect(b[0]!.toISOString()).toBe("2026-10-31T23:00:00.000Z");
    expect(b[30]!.toISOString()).toBe("2026-11-30T23:00:00.000Z");
  });

  it("keeps a DST day at its real length", () => {
    // Berlin leaves summer time on Sun 25 Oct 2026: that day has 25 hours.
    const [start, end] = zonedDayBoundaries("2026-10-25", "2026-10-25", "Europe/Berlin");
    expect((end!.getTime() - start!.getTime()) / 3_600_000).toBe(25);
  });

  it("covers a whole year", () => {
    expect(zonedDayBoundaries("2026-01-01", "2026-12-31", "UTC")).toHaveLength(366);
  });

  it("rejects a malformed date", () => {
    expect(() => zonedDayBoundaries("2026-1-1", "2026-12-31", "UTC")).toThrow();
  });
});

describe("isValidTimeZone", () => {
  it("knows real zones and refuses made-up ones", () => {
    expect(isValidTimeZone("Europe/Berlin")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
  });
});

describe("formatMinutes", () => {
  it("formats hours and minutes", () => {
    expect(formatMinutes(595)).toBe("9h 55m");
    expect(formatMinutes(120)).toBe("2h");
    expect(formatMinutes(45)).toBe("45m");
    expect(formatMinutes(0)).toBe("0m");
  });
});

describe("rangeDayCount", () => {
  it("counts both ends", () => {
    expect(rangeDayCount("2026-11-01", "2026-11-30")).toBe(30);
    expect(rangeDayCount("2026-01-01", "2026-12-31")).toBe(365);
    expect(rangeDayCount("2026-12-02", "2026-12-02")).toBe(1);
  });

  it("measures a huge span without iterating it", () => {
    expect(rangeDayCount("0000-01-01", "9999-12-31")).toBeGreaterThan(3_000_000);
  });
});
