import { describe, it, expect } from "vitest";
import type { FeedRowEvent } from "../activityRow";
import { foldFeed } from "../foldFeed";

let seq = 0;
function row(overrides: Partial<FeedRowEvent>): FeedRowEvent {
  seq += 1;
  return {
    id: `evt-${seq}`,
    createdAt: new Date("2026-06-17T12:00:00.000Z"),
    hint: { template: "{actor} pushed {entityRef}", iconKind: "github" },
    entityRef: "thing",
    actor: { id: "user-james", name: "James", image: null },
    workspace: null,
    source: "internal",
    channel: null,
    ...overrides,
  };
}

describe("foldFeed", () => {
  it("folds a burst on one branch into one thread, led by the merge", () => {
    const pushed = row({ subjectKey: "github:acme/app:fix-geo" });
    const merged = row({
      subjectKey: "github:acme/app:fix-geo",
      hint: { template: "{actor} merged {entityRef}", iconKind: "shipped" },
    });
    const opened = row({ subjectKey: "github:acme/app:fix-geo" });
    const other = row({ subjectKey: "ticket:t-1" });

    const threads = foldFeed([pushed, merged, other, opened]);

    expect(threads).toHaveLength(2);
    expect(threads[0]!.lead).toBe(merged);
    expect(threads[0]!.earlier).toEqual([pushed, opened]);
    expect(threads[1]).toEqual({ lead: other, earlier: [] });
  });

  it("keeps two people's work on one thing apart", () => {
    const mine = row({ subjectKey: "ticket:t-1" });
    const theirs = row({
      subjectKey: "ticket:t-1",
      actor: { id: "user-andi", name: "Andi", image: null },
    });

    expect(foldFeed([mine, theirs])).toHaveLength(2);
  });

  it("folds an agent's rows with its owner's only when agents are grouped", () => {
    const owner = { id: "user-james", name: "James", image: null };
    const mine = row({ subjectKey: "ticket:t-1", person: owner });
    const agents = row({
      subjectKey: "ticket:t-1",
      actor: { id: "shadow-1", name: "James (desktop)", image: null, isAgent: true },
      person: owner,
      via: { kind: "agent", name: "James (desktop)" },
    });

    expect(foldFeed([mine, agents], { groupAgents: true })).toHaveLength(1);
    expect(foldFeed([mine, agents], { groupAgents: false })).toHaveLength(2);
  });

  it("never folds rows without a subject", () => {
    expect(foldFeed([row({}), row({})])).toHaveLength(2);
  });
});
