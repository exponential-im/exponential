// @vitest-environment node
/**
 * Route-handler tests for the auto-confirm cron (ADR-0088): fail closed without
 * CRON_SECRET, reject bad bearers, run the service otherwise. The rule itself
 * is covered by TimeEntryService.test.ts ("autoConfirmDue").
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const { headersMock, autoConfirmMock, reportMock } = vi.hoisted(() => ({
  headersMock: vi.fn(),
  autoConfirmMock: vi.fn(),
  reportMock: vi.fn(),
}));

vi.mock("next/headers", () => ({ headers: headersMock }));
vi.mock("~/server/db", () => ({ db: { __stub: "db" } }));
vi.mock("~/server/utils/reportHandledErrorServer", () => ({ reportHandledErrorServer: reportMock }));
vi.mock("~/server/services/timeEntry/TimeEntryService", () => ({
  TimeEntryService: vi.fn().mockImplementation(function () {
    return { autoConfirmDue: autoConfirmMock };
  }),
}));

import { GET } from "../auto-confirm-time/route";

const request = {} as NextRequest;

function authHeader(value: string | null) {
  headersMock.mockResolvedValue(new Headers(value === null ? {} : { authorization: value }));
}

describe("/api/cron/auto-confirm-time", () => {
  const originalSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    process.env.CRON_SECRET = "test-secret";
    autoConfirmMock.mockResolvedValue({ users: 1, confirmed: 4, failedUserIds: [] });
    authHeader("Bearer test-secret");
  });

  afterEach(() => {
    process.env.CRON_SECRET = originalSecret;
    vi.restoreAllMocks();
  });

  it("refuses to run when CRON_SECRET is not configured", async () => {
    delete process.env.CRON_SECRET;
    expect((await GET(request)).status).toBe(503);
    expect(autoConfirmMock).not.toHaveBeenCalled();
  });

  it.each([null, "Bearer wrong", "test-secret"])("rejects a missing or wrong bearer (%j)", async (value) => {
    authHeader(value);
    expect((await GET(request)).status).toBe(401);
    expect(autoConfirmMock).not.toHaveBeenCalled();
  });

  it("runs the auto-confirm and answers with its counts", async () => {
    const response = await GET(request);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, users: 1, confirmed: 4, failedUserIds: [] });
    expect(reportMock).not.toHaveBeenCalled();
    expect(autoConfirmMock).toHaveBeenCalledWith({ now: expect.any(Date) });
  });

  it("still answers 200 when some people failed, and reports them", async () => {
    autoConfirmMock.mockResolvedValue({ users: 2, confirmed: 3, failedUserIds: ["u2"] });
    expect((await GET(request)).status).toBe(200);
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), {
      area: "cron.auto-confirm-time",
      kind: "partial",
      context: { failedUserIds: "u2" },
    });
  });

  it("answers 500 and reports when the run throws", async () => {
    autoConfirmMock.mockRejectedValue(new Error("db down"));
    expect((await GET(request)).status).toBe(500);
    expect(reportMock).toHaveBeenCalledWith(expect.any(Error), { area: "cron.auto-confirm-time" });
  });
});
