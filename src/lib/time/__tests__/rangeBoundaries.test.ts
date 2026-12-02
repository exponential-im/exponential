import { describe, it, expect } from "vitest";
import { formatMinutes, rangeBoundaries } from "../rangeBoundaries";

describe("rangeBoundaries", () => {
  it("returns one start per day plus the end of the last day", () => {
    const b = rangeBoundaries(new Date(2026, 10, 1, 15), new Date(2026, 10, 30, 2));
    expect(b).toHaveLength(31);
    expect(b[0]).toEqual(new Date(2026, 10, 1));
    expect(b[30]).toEqual(new Date(2026, 11, 1));
  });

  it("covers a single day", () => {
    expect(rangeBoundaries(new Date(2026, 10, 29), new Date(2026, 10, 29))).toEqual([
      new Date(2026, 10, 29),
      new Date(2026, 10, 30),
    ]);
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
