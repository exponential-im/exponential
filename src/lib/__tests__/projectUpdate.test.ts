import { describe, it, expect } from "vitest";
import { isProjectUpdateStale } from "../projectUpdate";

describe("isProjectUpdateStale", () => {
  const now = new Date(2026, 11, 10, 9, 0);

  it("is fresh for 7 days", () => {
    expect(isProjectUpdateStale(new Date(2026, 11, 3, 23, 0), now)).toBe(false);
  });

  it("is stale from the 8th day", () => {
    expect(isProjectUpdateStale(new Date(2026, 11, 2, 9, 0), now)).toBe(true);
  });
});
