// @vitest-environment node
/**
 * Route-handler tests for the public insight update: the gates in front of
 * `applyInsightUpdates` (covered in services/forms/__tests__/insightStatus.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const { findFirst, checkRateLimit, applyInsightUpdates } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  checkRateLimit: vi.fn(),
  applyInsightUpdates: vi.fn(),
}));
vi.mock("~/server/db", () => ({ db: { form: { findFirst } } }));
vi.mock("~/server/utils/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/utils/rateLimit")>()),
  checkRateLimit,
}));
vi.mock("~/server/services/forms/insightStatus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/services/forms/insightStatus")>()),
  applyInsightUpdates,
}));

import { POST } from "../[slug]/insights/update/route";

function post(body: unknown): Promise<Response> {
  const request = new Request("https://app.test/api/forms/board/insights/update", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }) as unknown as NextRequest;
  return POST(request, { params: Promise.resolve({ slug: "board" }) });
}

const optedInForm = {
  id: "form-1",
  slug: "board",
  workspaceId: "ws-1",
  destinations: [{ type: "create_insight", config: { exposeStatus: true } }],
};

beforeEach(() => {
  findFirst.mockReset().mockResolvedValue(optedInForm);
  checkRateLimit.mockReset().mockResolvedValue({ success: true, retryAfterSeconds: 0 });
  applyInsightUpdates.mockReset().mockResolvedValue({ updated: 1, withdrawn: 1 });
});

describe("POST /api/forms/[slug]/insights/update", () => {
  it("applies votes and withdrawals for an opted-in, active form", async () => {
    const res = await post({ votes: [{ ref: "a.b", count: 7 }], withdraw: ["c.d"] });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, updated: 1, withdrawn: 1 });
    expect(applyInsightUpdates).toHaveBeenCalledWith(expect.anything(), optedInForm, {
      votes: [{ ref: "a.b", count: 7 }],
      withdraw: ["c.d"],
    });
  });

  it("accepts a body with only one of the two lists", async () => {
    const res = await post({ votes: [{ ref: "a.b", count: 0 }] });

    expect(res.status).toBe(200);
    expect(applyInsightUpdates).toHaveBeenCalledWith(expect.anything(), optedInForm, {
      votes: [{ ref: "a.b", count: 0 }],
      withdraw: [],
    });
  });

  it("drops fields other than ref and count from a vote", async () => {
    await post({ votes: [{ ref: "a.b", count: 2, source: "someone-else" }] });

    expect(applyInsightUpdates.mock.calls[0]![2]).toEqual({
      votes: [{ ref: "a.b", count: 2 }],
      withdraw: [],
    });
  });

  it.each([
    ["the form does not exist or is inactive", null],
    ["the form has not opted in", { ...optedInForm, destinations: [{ type: "create_insight", config: {} }] }],
  ])("404s without writing when %s", async (_name, form) => {
    findFirst.mockResolvedValue(form);

    const res = await post({ votes: [{ ref: "a.b", count: 1 }] });

    expect(res.status).toBe(404);
    expect(applyInsightUpdates).not.toHaveBeenCalled();
  });

  it.each([
    ["the body is not JSON", "not json"],
    ["the body is not an object", JSON.stringify([1])],
    ["votes is not an array", { votes: "a.b" }],
    ["withdraw is not an array", { withdraw: "a.b" }],
    ["a count is negative", { votes: [{ ref: "a.b", count: -1 }] }],
    ["a count is not an integer", { votes: [{ ref: "a.b", count: 1.5 }] }],
    ["a count is too large", { votes: [{ ref: "a.b", count: 10_000_001 }] }],
    ["a count is a string", { votes: [{ ref: "a.b", count: "3" }] }],
    ["a vote has no ref", { votes: [{ count: 3 }] }],
    ["a withdraw ref is not a string", { withdraw: [3] }],
    ["a ref is too long", { withdraw: ["a." + "b".repeat(200)] }],
    [
      "there are too many items in total",
      {
        votes: Array.from({ length: 30 }, () => ({ ref: "a.b", count: 1 })),
        withdraw: Array.from({ length: 21 }, () => "c.d"),
      },
    ],
  ])("400s when %s", async (_name, body) => {
    const res = await post(body);

    expect(res.status).toBe(400);
    expect(findFirst).not.toHaveBeenCalled();
    expect(applyInsightUpdates).not.toHaveBeenCalled();
  });

  it("429s when the IP is over its limit", async () => {
    checkRateLimit.mockResolvedValue({ success: false, retryAfterSeconds: 30 });

    const res = await post({ votes: [{ ref: "a.b", count: 1 }] });

    expect(res.status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ name: "forms-insight-update-ip", key: "203.0.113.7" }),
    );
    expect(findFirst).not.toHaveBeenCalled();
  });
});
