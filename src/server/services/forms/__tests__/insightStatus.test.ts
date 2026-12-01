// @vitest-environment node
/**
 * Unit tests for the insight status reference: the signed capability a
 * `create_insight` form hands back at intake, and the state it can be traded
 * for. Pins that a ref only verifies for the form that issued it, that the read
 * is scoped to insights that form created, and that nothing but triage state
 * leaves. Prisma is mocked, so no real DB is touched.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import {
  applyInsightUpdates,
  exposesInsightStatus,
  findStatusForm,
  insightIdFromStatusRef,
  insightStatusRefFor,
  insightStatusRefFromOutcomes,
  readInsightStatuses,
} from "../insightStatus";
import { formInsightSource } from "../destinations/CreateInsightDestination";

const db = mockDeep<PrismaClient>();
const form = { slug: "board", workspaceId: "ws-1" };
const optedIn = [
  { type: "create_insight", config: { productId: "p1", exposeStatus: true } },
];

beforeEach(() => {
  mockReset(db);
  process.env.AUTH_SECRET = "test-secret";
});

describe("insight status ref", () => {
  it("round-trips for the form that issued it", () => {
    const ref = insightStatusRefFor("board", "ins1");
    expect(insightIdFromStatusRef("board", ref)).toBe("ins1");
  });

  it.each([
    ["another form's slug", () => insightIdFromStatusRef("other", insightStatusRefFor("board", "ins1"))],
    ["a swapped insight id", () => insightIdFromStatusRef("board", insightStatusRefFor("board", "ins1").replace("ins1", "ins2"))],
    ["a bare insight id", () => insightIdFromStatusRef("board", "ins1")],
    ["an empty signature", () => insightIdFromStatusRef("board", "ins1.")],
    ["a different signing secret", () => insightIdFromStatusRef("board", insightStatusRefFor("board", "ins1", "other-secret"))],
  ])("rejects %s", (_name, read) => {
    expect(read()).toBeNull();
  });
});

describe("exposesInsightStatus", () => {
  it("is true only when a create_insight destination sets exposeStatus: true", () => {
    expect(exposesInsightStatus(optedIn)).toBe(true);
    expect(exposesInsightStatus([{ type: "create_insight", config: { productId: "p1" } }])).toBe(false);
    expect(exposesInsightStatus([{ type: "create_insight", config: { exposeStatus: "true" } }])).toBe(false);
    expect(exposesInsightStatus([{ type: "create_deal", config: { exposeStatus: true } }])).toBe(false);
    expect(exposesInsightStatus(null)).toBe(false);
  });
});

describe("insightStatusRefFromOutcomes", () => {
  const created = [{ type: "create_insight", ok: true, detail: { insightId: "ins1" } }];

  it("returns a verifiable ref when the form opted in and an insight was created", () => {
    const ref = insightStatusRefFromOutcomes("board", optedIn, created);
    expect(ref && insightIdFromStatusRef("board", ref)).toBe("ins1");
  });

  it("returns null when the form did not opt in", () => {
    expect(
      insightStatusRefFromOutcomes("board", [{ type: "create_insight", config: {} }], created),
    ).toBeNull();
  });

  it("returns null when the destination failed", () => {
    expect(
      insightStatusRefFromOutcomes("board", optedIn, [
        { type: "create_insight", ok: false, error: "boom" },
      ]),
    ).toBeNull();
  });
});

describe("readInsightStatuses", () => {
  it("never queries when no ref verifies", async () => {
    expect(await readInsightStatuses(db, form, ["ins1", "ins2.forged"])).toEqual([]);
    expect(db.insight.findMany).not.toHaveBeenCalled();
  });

  it("scopes the read to verified ids created through this form in its workspace", async () => {
    db.insight.findMany.mockResolvedValue([]);
    const ref = insightStatusRefFor("board", "ins1");

    await readInsightStatuses(db, form, [ref, "ins2.forged"]);

    expect(db.insight.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: { in: ["ins1"] },
          source: "form:board",
          product: { workspaceId: "ws-1" },
        },
      }),
    );
  });

  it("returns triage state, and the published text, keyed by ref", async () => {
    const ref = insightStatusRefFor("board", "ins1");
    db.insight.findMany.mockResolvedValue([
      {
        id: "ins1",
        title: "Export to CSV",
        body: "Rewritten by the team",
        status: "LINKED",
        publishedAt: new Date(),
        parkedAt: null,
        features: [{ feature: { status: "IN_PROGRESS" } }],
        duplicateOf: null,
      },
    ] as never);

    expect(await readInsightStatuses(db, form, [ref])).toEqual([
      {
        ref,
        status: "LINKED",
        published: true,
        selfPublished: true,
        parked: false,
        duplicate: false,
        featureStatuses: ["IN_PROGRESS"],
        title: "Export to CSV",
        body: "Rewritten by the team",
      },
    ]);
  });

  it("never returns the text of an insight that is not published itself", async () => {
    const ref = insightStatusRefFor("board", "ins1");
    db.insight.findMany.mockResolvedValue([
      {
        id: "ins1",
        title: "Raw text with personal details",
        body: "My flat at ...",
        status: "INBOX",
        publishedAt: null,
        parkedAt: null,
        features: [],
        duplicateOf: {
          title: "Canonical",
          body: null,
          status: "TRIAGED",
          publishedAt: new Date(),
          parkedAt: null,
          features: [],
          product: { workspaceId: "ws-1" },
        },
      },
    ] as never);

    const [status] = await readInsightStatuses(db, form, [ref]);

    expect(status).toMatchObject({ published: true, selfPublished: false, duplicate: true });
    expect(status).not.toHaveProperty("title");
    expect(status).not.toHaveProperty("body");
  });

  it("reports a duplicate with the state of the insight it defers to", async () => {
    const ref = insightStatusRefFor("board", "ins1");
    db.insight.findMany.mockResolvedValue([
      {
        id: "ins1",
        status: "INBOX",
        publishedAt: null,
        parkedAt: null,
        features: [],
        duplicateOf: {
          status: "LINKED",
          publishedAt: new Date(),
          parkedAt: null,
          features: [{ feature: { status: "SHIPPED" } }],
          product: { workspaceId: "ws-1" },
        },
      },
    ] as never);

    expect(await readInsightStatuses(db, form, [ref])).toEqual([
      {
        ref,
        status: "LINKED",
        published: true,
        selfPublished: false,
        parked: false,
        duplicate: true,
        featureStatuses: ["SHIPPED"],
      },
    ]);
  });

  it("never reports a canonical insight from another workspace", async () => {
    const ref = insightStatusRefFor("board", "ins1");
    db.insight.findMany.mockResolvedValue([
      {
        id: "ins1",
        status: "INBOX",
        publishedAt: null,
        parkedAt: null,
        features: [],
        duplicateOf: {
          status: "LINKED",
          publishedAt: new Date(),
          parkedAt: null,
          features: [{ feature: { status: "SHIPPED" } }],
          product: { workspaceId: "ws-other" },
        },
      },
    ] as never);

    expect(await readInsightStatuses(db, form, [ref])).toEqual([
      {
        ref,
        status: "INBOX",
        published: false,
        selfPublished: false,
        parked: false,
        duplicate: false,
        featureStatuses: [],
      },
    ]);
  });

  it("reads with the same source stamp the create_insight destination writes", async () => {
    db.insight.findMany.mockResolvedValue([]);
    await readInsightStatuses(db, form, [insightStatusRefFor("board", "ins1")]);

    const call = db.insight.findMany.mock.calls[0]![0]!;
    expect(call.where?.source).toBe(formInsightSource("board"));
  });
});

describe("applyInsightUpdates", () => {
  const formWithId = { id: "form-1", ...form };
  const scope = { source: "form:board", product: { workspaceId: "ws-1" } };

  it("does nothing when no ref verifies", async () => {
    expect(
      await applyInsightUpdates(db, formWithId, {
        votes: [{ ref: "ins1.forged", count: 3 }],
        withdraw: ["ins2"],
      }),
    ).toEqual({ updated: 0, withdrawn: 0 });
    expect(db.insight.findMany).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("sets the vote count only on insights this form created", async () => {
    db.insight.findMany.mockResolvedValue([{ id: "ins1" }] as never);
    db.$executeRaw.mockResolvedValue(1);

    const result = await applyInsightUpdates(db, formWithId, {
      votes: [
        { ref: insightStatusRefFor("board", "ins1"), count: 12 },
        { ref: insightStatusRefFor("board", "ins2"), count: 4 },
      ],
      withdraw: [],
    });

    expect(db.insight.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["ins1", "ins2"] }, ...scope },
      select: { id: true },
    });
    // ins2 is not this form's insight: no write for it.
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.$executeRaw.mock.calls[0]!.slice(1)).toEqual([12, "ins1"]);
    expect(result).toEqual({ updated: 1, withdrawn: 0 });
  });

  it("writes the votes without going through insight.update (updatedAt stays)", async () => {
    db.insight.findMany.mockResolvedValue([{ id: "ins1" }] as never);
    db.$executeRaw.mockResolvedValue(1);

    await applyInsightUpdates(db, formWithId, {
      votes: [{ ref: insightStatusRefFor("board", "ins1"), count: 2 }],
      withdraw: [],
    });

    expect(db.insight.update).not.toHaveBeenCalled();
    expect(db.insight.updateMany).not.toHaveBeenCalled();
    expect(db.$executeRaw.mock.calls[0]![0].join("?")).toContain('SET "votes" = ?');
  });

  it("withdraws only unpublished insights of this form, and clears their old submission copies", async () => {
    db.insight.findMany.mockResolvedValue([{ id: "ins1" }] as never);
    db.$transaction.mockResolvedValue([{ count: 1 }, { count: 1 }] as never);

    const result = await applyInsightUpdates(db, formWithId, {
      votes: [],
      withdraw: [insightStatusRefFor("board", "ins1"), insightStatusRefFor("other", "ins9")],
    });

    expect(db.insight.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["ins1"] }, publishedAt: null, ...scope },
      select: { id: true },
    });
    expect(db.formSubmission.updateMany).toHaveBeenCalledWith({
      where: { formId: "form-1", result: { array_contains: [{ detail: { insightId: "ins1" } }] } },
      data: { data: {} },
    });
    expect(db.insight.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ins1"] }, publishedAt: null },
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ updated: 0, withdrawn: 1 });
  });

  it("counts only what was deleted when the insight was published in between", async () => {
    db.insight.findMany.mockResolvedValue([{ id: "ins1" }] as never);
    db.$transaction.mockResolvedValue([{ count: 1 }, { count: 0 }] as never);

    const result = await applyInsightUpdates(db, formWithId, {
      votes: [],
      withdraw: [insightStatusRefFor("board", "ins1")],
    });

    expect(result).toEqual({ updated: 0, withdrawn: 0 });
  });

  it("withdraws nothing when the insight is published or not this form's", async () => {
    db.insight.findMany.mockResolvedValue([]);

    const result = await applyInsightUpdates(db, formWithId, {
      votes: [],
      withdraw: [insightStatusRefFor("board", "ins1")],
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.insight.deleteMany).not.toHaveBeenCalled();
    expect(result).toEqual({ updated: 0, withdrawn: 0 });
  });
});

describe("findStatusForm", () => {
  it("returns an active, opted-in form", async () => {
    const stored = { id: "form-1", slug: "board", workspaceId: "ws-1", destinations: optedIn };
    db.form.findFirst.mockResolvedValue(stored as never);

    expect(await findStatusForm(db, "board")).toBe(stored);
    expect(db.form.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { slug: "board", isActive: true } }),
    );
  });

  it("returns null for a missing form or one that did not opt in", async () => {
    db.form.findFirst.mockResolvedValue(null);
    expect(await findStatusForm(db, "board")).toBeNull();

    db.form.findFirst.mockResolvedValue({
      id: "form-1",
      slug: "board",
      workspaceId: "ws-1",
      destinations: [{ type: "create_insight", config: { productId: "p1" } }],
    } as never);
    expect(await findStatusForm(db, "board")).toBeNull();
  });
});
