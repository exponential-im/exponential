import { describe, expect, it, vi } from "vitest";

// Both pull in the database client; these tests exercise the pure parts only.
vi.mock("~/server/services/embedding/EmbeddingTriggerService", () => ({ getEmbeddingTriggerService: () => ({ triggerPageEmbedding: vi.fn() }) }));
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

describe("groupForPreRead — key results at risk", () => {
  it("puts the OKR review section under Risks, not Status", () => {
    const withOkr: AgendaSnapshot = {
      ...agenda,
      sections: [
        ...agenda.sections,
        { key: "okr", type: "okr_review", title: "Key results at risk", items: [
          { id: "k1", sectionKey: "okr", title: "Reach 100 customers", refType: "key_result", refId: "kr1", order: 0, detail: "never checked in" },
        ] },
      ],
    };
    const groups = groupForPreRead(withOkr);
    expect(groups.find((g) => g.part === "status")!.sections.map((s) => s.title)).not.toContain("Key results at risk");
    expect(groups.find((g) => g.part === "risks")!.sections.map((s) => s.title)).toEqual([
      "Key results at risk",
      "Carried over again and again",
    ]);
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

vi.mock("~/server/services/pages/revisions", () => ({ recordPageRevision: vi.fn() }));
vi.mock("~/server/services/pages/page-links", () => ({ syncPageLinks: vi.fn() }));

describe("createPreReadPage writes like every other agenda writer", () => {
  /** A fake db whose stored agenda can be changed by "another writer" mid-flight. */
  function fakeDb(opts: { conflictOnce?: boolean } = {}) {
    let stored: AgendaSnapshot = { ...agenda };
    const pages = new Set<string>(["page-winner"]);
    const isolation: unknown[] = [];
    let created = 0;
    let conflicted = false;
    const tx = {
      $queryRaw: vi.fn(),
      ceremonyOccurrence: {
        findUnique: vi.fn(async () => ({ agenda: stored })),
        update: vi.fn(async ({ data }: { data: { agenda: AgendaSnapshot } }) => {
          if (opts.conflictOnce && !conflicted) {
            conflicted = true;
            // Another click committed first; this transaction fails to serialise.
            stored = { ...stored, preReadPageId: "page-winner" };
            throw Object.assign(new Error("serialization failure"), { code: "P2034" });
          }
          stored = data.agenda;
        }),
      },
      knowledgePage: {
        create: vi.fn(async () => ({ id: `page-${++created}` })),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (pages.has(where.id) ? { id: where.id } : null)),
      },
    };
    const db = {
      ceremonyOccurrence: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "occ-1",
          workspaceId: "ws-1",
          scheduledStart: new Date("2026-12-01T09:00:00Z"),
          agenda: stored,
          ceremony: { name: "Product Prioritisation", timezone: "Europe/Berlin", projects: [] },
        })),
      },
      knowledgePage: tx.knowledgePage,
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>, o?: { isolationLevel?: unknown }) => {
        isolation.push(o?.isolationLevel);
        return fn(tx);
      }),
    };
    return { db, isolation, stored: () => stored };
  }

  it("uses a serializable transaction and stores the link", async () => {
    const { createPreReadPage } = await import("../preReadPage");
    const f = fakeDb();
    const res = await createPreReadPage(f.db as never, "occ-1", "user-1", { invoke: async () => "{}" });
    expect(f.isolation).toEqual(["Serializable"]);
    expect(res).toMatchObject({ pageId: "page-1", created: true });
    expect(f.stored().preReadPageId).toBe("page-1");
  });

  it("on a serialization conflict, retries and returns the page the other writer linked", async () => {
    const { createPreReadPage } = await import("../preReadPage");
    const f = fakeDb({ conflictOnce: true });
    const res = await createPreReadPage(f.db as never, "occ-1", "user-1", { invoke: async () => "{}" });
    expect(f.isolation).toHaveLength(2);
    expect(res).toEqual({ pageId: "page-winner", created: false, hasProse: null });
    expect(f.stored().preReadPageId).toBe("page-winner");
  });
});
