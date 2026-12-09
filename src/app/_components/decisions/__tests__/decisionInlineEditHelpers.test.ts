/**
 * Pure helpers behind editing a Decision in place (ticket 1049): the cache
 * patch an optimistic save writes, the tags a saved picker will show, and
 * whose approvals a new statement clears.
 */

import { describe, expect, it } from "vitest";
import { applyDecisionPatch } from "../useDecisionCache";
import { optimisticEntityTags } from "../DecisionTags";
import { answeredApprovers } from "../DecisionInlineFields";

const decision = {
  id: "d1",
  title: "Old title" as string | null,
  statement: "Old statement",
  body: null as string | null,
  status: "OPEN" as const,
};

describe("applyDecisionPatch", () => {
  it("patches the cached decision it names", () => {
    expect(applyDecisionPatch(decision, "d1", { statement: "New" })?.statement).toBe("New");
  });

  it("leaves another decision and an empty cache alone", () => {
    expect(applyDecisionPatch(decision, "d2", { statement: "New" })).toBe(decision);
    expect(applyDecisionPatch(undefined, "d1", { statement: "New" })).toBeUndefined();
  });

  it("stores an emptied title as none, as the server does", () => {
    expect(applyDecisionPatch(decision, "d1", { title: "   " })?.title).toBeNull();
    expect(applyDecisionPatch(decision, "d1", { title: " Short " })?.title).toBe("Short");
  });

  it("keeps fields the patch does not name", () => {
    const next = applyDecisionPatch(decision, "d1", { body: "Context" });
    expect(next).toMatchObject({ title: "Old title", statement: "Old statement", body: "Context" });
  });
});

describe("optimisticEntityTags", () => {
  const pillar = { id: "p1", name: "Ingestion" };
  const label = { id: "l1", name: "bug" };

  it("resolves the chosen ids from the workspace's tags, in picker order", () => {
    expect(optimisticEntityTags([], [pillar, label], ["l1", "p1"])).toEqual([label, pillar]);
  });

  it("removes tags that were unchosen", () => {
    expect(optimisticEntityTags([pillar, label], [pillar, label], ["p1"])).toEqual([pillar]);
  });

  it("keeps a current tag the workspace list has not loaded, and skips unknown ids", () => {
    expect(optimisticEntityTags([pillar], [], ["p1", "missing"])).toEqual([pillar]);
  });
});

describe("answeredApprovers", () => {
  it("names approvers who approved or declined, not those still pending", () => {
    expect(
      answeredApprovers([
        { label: "Ana", state: "APPROVED" },
        { label: "Ben", state: "PENDING" },
        { label: "Project Lead", state: "DECLINED" },
      ]),
    ).toEqual(["Ana", "Project Lead"]);
  });
});
