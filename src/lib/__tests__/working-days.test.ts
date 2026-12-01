import { describe, expect, it } from "vitest";
import { addWorkingDays } from "../working-days";

const at = (iso: string) => new Date(iso);

describe("addWorkingDays (Mon to Fri, UTC, no holidays)", () => {
  it("Friday plus two working days is Tuesday, at the same time of day", () => {
    // 2026-12-04 is a Friday.
    expect(addWorkingDays(at("2026-12-04T15:00:00.000Z"), 2)).toEqual(at("2026-12-08T15:00:00.000Z"));
  });

  it("stays inside the week when it can", () => {
    // Monday to Wednesday, Tuesday to Thursday.
    expect(addWorkingDays(at("2026-11-30T09:30:00.000Z"), 2)).toEqual(at("2026-12-02T09:30:00.000Z"));
    expect(addWorkingDays(at("2026-12-01T09:30:00.000Z"), 2)).toEqual(at("2026-12-03T09:30:00.000Z"));
  });

  it("skips the weekend: Thursday plus two is Monday", () => {
    expect(addWorkingDays(at("2026-12-03T23:59:00.000Z"), 2)).toEqual(at("2026-12-07T23:59:00.000Z"));
  });

  it("a weekend start counts from the first moment of Monday, so two full working days pass", () => {
    const wednesday = at("2026-12-09T00:00:00.000Z");
    expect(addWorkingDays(at("2026-12-05T10:00:00.000Z"), 2)).toEqual(wednesday); // Saturday
    expect(addWorkingDays(at("2026-12-06T22:00:00.000Z"), 2)).toEqual(wednesday); // Sunday
  });

  it("zero working days is the start itself on a working day, and Monday morning from a weekend", () => {
    expect(addWorkingDays(at("2026-12-04T15:00:00.000Z"), 0)).toEqual(at("2026-12-04T15:00:00.000Z"));
    expect(addWorkingDays(at("2026-12-05T10:00:00.000Z"), 0)).toEqual(at("2026-12-07T00:00:00.000Z"));
  });

  it("counts a week of working days across one weekend", () => {
    expect(addWorkingDays(at("2026-12-01T08:00:00.000Z"), 5)).toEqual(at("2026-12-08T08:00:00.000Z"));
  });

  it("does not change the date it was given", () => {
    const start = at("2026-12-05T10:00:00.000Z");
    addWorkingDays(start, 2);
    expect(start).toEqual(at("2026-12-05T10:00:00.000Z"));
  });
});
