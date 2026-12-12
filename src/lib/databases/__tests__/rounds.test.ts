import { describe, expect, it } from "vitest";

import type { PropertyDef } from "../schema";
import {
  expectedAnswerers,
  parseAnsweredBy,
  presentCell,
  rowIsComplete,
  sealedCellMarkdown,
  storeAnsweredBy,
  summarise,
  type AnsweredBy,
} from "../rounds";

const points: PropertyDef = {
  id: "p_points",
  name: "Points",
  type: "select",
  options: [
    { id: "o1", name: "1" },
    { id: "o3", name: "3" },
    { id: "o5", name: "5" },
    { id: "o8", name: "8" },
  ],
};
const meant: PropertyDef = { id: "p_meant", name: "Meant", type: "number" };

describe("answeredBy", () => {
  it("round-trips each and person", () => {
    const by: Record<string, AnsweredBy> = { a: { kind: "each" }, b: { kind: "person", propertyId: "from" } };
    expect(parseAnsweredBy(storeAnsweredBy(by), ["a", "b"])).toEqual(by);
  });

  it("reads a missing or odd entry as each", () => {
    expect(parseAnsweredBy({ a: 3 }, ["a", "b"])).toEqual({ a: { kind: "each" }, b: { kind: "each" } });
  });
});

describe("expectedAnswerers", () => {
  const members = ["james", "andi"];
  it("is every member for each", () => {
    expect(expectedAnswerers({ kind: "each" }, {}, members)).toEqual(members);
  });
  it("is the person the column names, when they are a member", () => {
    expect(expectedAnswerers({ kind: "person", propertyId: "from" }, { from: ["andi"] }, members)).toEqual(["andi"]);
    expect(expectedAnswerers({ kind: "person", propertyId: "from" }, { from: ["zineb"] }, members)).toEqual([]);
    expect(expectedAnswerers({ kind: "person", propertyId: "from" }, {}, members)).toEqual([]);
  });
});

describe("rowIsComplete", () => {
  const ids = ["p_meant", "p_landed"];
  const by: Record<string, AnsweredBy> = {
    p_meant: { kind: "person", propertyId: "from" },
    p_landed: { kind: "person", propertyId: "to" },
  };
  const values = { from: ["james"], to: ["andi"] };
  const members = ["james", "andi"];

  it("waits for everyone due", () => {
    expect(rowIsComplete(ids, by, values, members, [{ propertyId: "p_meant", userId: "james", value: 4 }])).toBe(false);
  });
  it("completes when every due cell is answered", () => {
    expect(
      rowIsComplete(ids, by, values, members, [
        { propertyId: "p_meant", userId: "james", value: 4 },
        { propertyId: "p_landed", userId: "andi", value: 2 },
      ]),
    ).toBe(true);
  });
  it("never completes a row nobody is due on", () => {
    expect(rowIsComplete(ids, by, {}, members, [])).toBe(false);
  });
  it("ignores an answer from someone not due", () => {
    expect(rowIsComplete(["p_meant"], by, values, members, [{ propertyId: "p_meant", userId: "andi", value: 1 }])).toBe(false);
  });
});

describe("presentCell", () => {
  const answers = [
    { propertyId: "p_points", userId: "james", value: "o3" },
    { propertyId: "p_points", userId: "andi", value: "o5" },
  ];

  it("before the reveal shows your own answer and who answered, never another's value", () => {
    const view = presentCell({
      propertyId: "p_points",
      viewerId: "james",
      anonymous: false,
      revealed: false,
      expected: ["james", "andi", "zineb"],
      answers,
    });
    expect(view).toMatchObject({ mine: "o3", answeredCount: 2, expectedCount: 3, isMine: true });
    expect(view.answeredBy).toEqual(["james", "andi"]);
    expect(view.waitingFor).toEqual(["zineb"]);
    expect(view.answers).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain("o5");
  });

  it("shows a non-member counts only", () => {
    const view = presentCell({
      propertyId: "p_points",
      viewerId: "admin",
      anonymous: false,
      revealed: false,
      expected: ["james", "andi"],
      answers,
    });
    expect(view.mine).toBeUndefined();
    expect(JSON.stringify(view)).not.toMatch(/o3|o5/);
  });

  it("hides who answered in an anonymous round, before and after", () => {
    const sealed = presentCell({ propertyId: "p_points", viewerId: "james", anonymous: true, revealed: false, expected: ["james", "andi"], answers });
    expect(sealed.answeredBy).toBeUndefined();
    expect(sealed.waitingFor).toBeUndefined();
    const revealed = presentCell({ propertyId: "p_points", viewerId: "james", anonymous: true, revealed: true, expected: ["james", "andi"], answers });
    expect(revealed.answers).toEqual([{ value: "o3" }, { value: "o5" }]);
  });

  it("after the reveal lists every answer, with the first value when it changed", () => {
    const view = presentCell({
      propertyId: "p_points",
      viewerId: "zineb",
      anonymous: false,
      revealed: true,
      expected: ["james", "andi"],
      answers: [{ propertyId: "p_points", userId: "james", value: "o5", firstRevealedValue: "o3" }],
    });
    expect(view.answers).toEqual([{ userId: "james", value: "o5", was: "o3" }]);
  });
});

describe("summarise and Markdown", () => {
  it("averages select cards by their names", () => {
    expect(summarise(points, ["o3", "o5", "o8"])).toEqual({ average: 5.33, spread: 5, count: 3 });
    expect(summarise(meant, [])).toBeNull();
  });

  it("renders a sealed cell without a value", () => {
    expect(sealedCellMarkdown(points, { revealed: false, expectedCount: 3, answeredCount: 1 })).toBe("Sealed · 1 of 3 answered");
  });

  it("renders revealed answers with names and the average", () => {
    const md = sealedCellMarkdown(
      points,
      { revealed: true, expectedCount: 2, answeredCount: 2, answers: [{ userId: "j", value: "o3" }, { userId: "a", value: "o5" }] },
      { personName: (id) => (id === "j" ? "James" : "Andi") },
    );
    expect(md).toBe("James 3 · Andi 5 (avg 4)");
  });
});
