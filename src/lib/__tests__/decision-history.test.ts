import { describe, expect, it } from "vitest";
import {
  decisionEventTone,
  describeDecisionEvent,
  joinNames,
} from "~/lib/decision-history";

const describeAs = (action: string, metadata: unknown = {}, actorName?: string) =>
  describeDecisionEvent({ action, metadata }, actorName);

describe("describeDecisionEvent", () => {
  it("names the status change on acceptance", () => {
    expect(describeAs("accepted", { from: "PROPOSED", to: "ACCEPTED" })).toBe(
      "accepted this decision (Proposed → Accepted)",
    );
  });

  it("names the successor on supersession", () => {
    expect(describeAs("superseded", { supersededByLabel: "D-0042" })).toBe(
      "marked this decision superseded by D-0042",
    );
  });

  it("lists edited fields in the page's words", () => {
    expect(describeAs("updated", { fields: ["title", "ownerId", "body"] })).toBe(
      "edited the title, owner and context",
    );
    expect(describeAs("updated", {})).toBe("edited this decision");
  });

  it("names who was asked to approve, and who was removed", () => {
    expect(describeAs("approver_added", { approvers: ["Andi", "Head of Product"] })).toBe(
      "asked Andi and Head of Product to approve",
    );
    expect(describeAs("approver_removed", { approvers: ["Andi"] })).toBe(
      "removed Andi as an approver",
    );
  });

  it("names the Position an approval was given for, but not the approver's own name", () => {
    expect(describeAs("approved", { approvers: ["Head of Product"] }, "Andi")).toBe(
      "approved as Head of Product",
    );
    expect(describeAs("approved", { approvers: ["Andi"] }, "Andi")).toBe("approved");
    expect(describeAs("declined", { approvers: ["Andi"] }, "Andi")).toBe("declined");
  });

  it("survives missing or malformed metadata", () => {
    expect(describeAs("approver_added", null)).toBe("named a required approver");
    expect(describeAs("accepted", "nonsense")).toBe("accepted this decision");
    expect(describeAs("something_new")).toBe("something new");
  });
});

describe("decisionEventTone", () => {
  it("colours approval answers", () => {
    expect(decisionEventTone("approved")).toBe("positive");
    expect(decisionEventTone("declined")).toBe("negative");
    expect(decisionEventTone("updated")).toBe("neutral");
  });
});

describe("joinNames", () => {
  it("joins with commas and a final and", () => {
    expect(joinNames(["a"])).toBe("a");
    expect(joinNames(["a", "b", "c"])).toBe("a, b and c");
  });
});
