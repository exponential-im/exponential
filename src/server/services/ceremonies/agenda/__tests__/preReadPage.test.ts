import { describe, expect, it, vi } from "vitest";

// Both pull in the database client; these tests exercise the pure parts only.
vi.mock("~/server/services/embedding/EmbeddingTriggerService", () => ({ getEmbeddingTriggerService: vi.fn() }));
vi.mock("~/server/services/pages/pageActivity", () => ({ recordPageActivity: vi.fn() }));
import {
  buildPreReadInput,
  groupForPreRead,
  parsePreReadProse,
  renderPreReadMarkdown,
  writePreReadProse,
} from "../preReadPage";
import { buildAgenda } from "../buildAgenda";
import type { AgendaSnapshot } from "../types";

const agenda: AgendaSnapshot = {
  version: 1,
  generatedAt: "2026-11-24T08:00:00Z",
  sections: [
    { key: "act", type: "occurrence_actions", title: "Action points", items: [
      { id: "a1", sectionKey: "act", title: "Send the tracker", refType: "action", refId: "x1", order: 0, href: "/w/clear/actions/x1", owner: "James" },
      { id: "a2", sectionKey: "act", title: "Review the [OSM] doc", refType: "action", refId: "x2", order: 1, carriedFromOccurrenceId: "o0", carryCount: 3 },
      { id: "a3", sectionKey: "act", title: "Done thing", refType: "action", refId: "x3", order: 2, resolvedAt: "2026-11-23T00:00:00Z", carryCount: 4 },
    ] },
    { key: "cyc", type: "cycle_progress", title: "Cycle 20", items: [
      { id: "c1", sectionKey: "cyc", title: "14 of 87 done", refType: "cycle", refId: "c20", order: 0 },
    ] },
    { key: "dm", type: "decisions_made", title: "Decisions made", items: [
      { id: "d1", sectionKey: "dm", title: "One entry point for all data", refType: "decision", refId: "d231", order: 0, href: "/w/clear/decisions/d/d231" },
    ] },
    { key: "dp", type: "decisions_pending", title: "Decisions pending", items: [] },
    { key: "blk", type: "blockers", title: "Blockers", items: [
      { id: "b1", sectionKey: "blk", title: "Prod deploys stuck", refType: "ticket", refId: "t1493", order: 0, detail: "since 16 Nov" },
    ] },
  ],
};

describe("groupForPreRead", () => {
  it("maps sections to the five headings, everything else is status", () => {
    const groups = groupForPreRead(agenda);
    expect(groups.map((g) => [g.part, g.sections.map((s) => s.title)])).toEqual([
      ["status", ["Action points", "Cycle 20"]],
      ["decisionsMade", ["Decisions made"]],
      ["decisionsNeeded", []],
      ["risks", ["Carried over again and again"]],
      ["blockers", ["Blockers"]],
    ]);
  });

  it("lists only unresolved items carried over twice or more as risks", () => {
    const risks = groupForPreRead(agenda).find((g) => g.part === "risks")!;
    expect(risks.sections[0]!.items.map((i) => i.id)).toEqual(["a2"]);
  });
});

describe("renderPreReadMarkdown", () => {
  it("renders headings, linked items, empty sections and the Actions footer", () => {
    const md = renderPreReadMarkdown(groupForPreRead(agenda), {
      intro: "Two decisions and one blocker to get through.",
      parts: { blockers: "Deploys are the main blocker." },
    });
    expect(md).toContain("> Two decisions and one blocker to get through.");
    expect(md).toContain("### 1. Status on action points");
    expect(md).toContain("**Action points**");
    expect(md).toContain("- [Send the tracker](/w/clear/actions/x1) — James");
    expect(md).toContain("- Review the \\[OSM\\] doc — carried over 3×");
    expect(md).toContain("- ~~Done thing~~ — carried over 4×");
    expect(md).toContain("### 3. Decisions needing your input\n\nNothing to raise.");
    expect(md).toContain("### 5. Blockers\n\nDeploys are the main blocker.\n\n- Prod deploys stuck — since 16 Nov");
    expect(md.trimEnd().endsWith("### Actions\n\n-")).toBe(true);
  });

  it("works without prose", () => {
    const md = renderPreReadMarkdown(groupForPreRead(agenda), null);
    expect(md.startsWith("### 1. Status on action points")).toBe(true);
  });
});

describe("pre-read prose", () => {
  it("fences the input as data and tags each part", () => {
    const input = buildPreReadInput("Product Prioritisation", "24 Nov 2026", groupForPreRead(agenda));
    expect(input.startsWith("<pre-read>\nMeeting: Product Prioritisation")).toBe(true);
    expect(input).toContain("[decisionsNeeded] 3. Decisions needing your input\n- (no items)");
    expect(input.endsWith("</pre-read>")).toBe(true);
  });

  it("parses JSON, strips links and newlines, and rejects junk", () => {
    const prose = parsePreReadProse('```json\n{"intro":"See [this](https://x.io) now.\\nThen go.","parts":{"risks":"Watch http://evil.example the deploys."}}\n```');
    expect(prose?.intro).toBe("See this now. Then go.");
    expect(prose?.parts?.risks).toBe("Watch  the deploys.");
    expect(prose?.parts?.status).toBeNull();
    expect(parsePreReadProse("not json")).toBeNull();
    expect(parsePreReadProse('{"intro": 5}')).toBeNull();
  });

  it("returns null instead of throwing when the model call fails", async () => {
    const prose = await writePreReadProse(
      { ceremonyName: "P", when: "today", groups: groupForPreRead(agenda) },
      { invoke: () => Promise.reject(new Error("down")) },
    );
    expect(prose).toBeNull();
  });
});

describe("buildAgenda keeps the pre-read page link", () => {
  it("carries preReadPageId across regeneration", () => {
    const rebuilt = buildAgenda([], [], { ...agenda, preReadPageId: "page-1" }, new Date("2026-11-25T00:00:00Z"));
    expect(rebuilt.preReadPageId).toBe("page-1");
  });
});
