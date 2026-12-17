/**
 * A DRI change turns the project driver off, cancels its open questions and
 * tells the new DRI.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

const emitAfterResponse = vi.fn();
vi.mock("~/server/services/notifications/emit/emitAfterResponse", () => ({
  emitAfterResponse: (...args: unknown[]) => emitAfterResponse(...args),
}));
vi.mock("~/server/services/notifications/emit/emitNotification", () => ({
  emitNotification: vi.fn(),
}));

import { onDriChange, onProjectWorkspaceMove } from "../onDriChange";

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

beforeEach(() => {
  mockReset(db);
  emitAfterResponse.mockReset();
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  db.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) => fn(db)) as any);
  db.driverQuestion.updateMany.mockResolvedValue({ count: 0 });
  db.$queryRaw.mockResolvedValue([]);
});

describe("onDriChange", () => {
  it("turns an enabled driver off, cancels open questions and tells the new DRI", async () => {
    db.projectDriver.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      onDriChange(db, { projectId: "p1", previousDriId: "old", newDriId: "new" }),
    ).resolves.toBe(true);
    expect(db.projectDriver.updateMany).toHaveBeenCalledWith({
      where: { projectId: "p1", enabled: true },
      data: { enabled: false, pausedReason: "dri_changed" },
    });
    expect(db.driverQuestion.updateMany).toHaveBeenCalledWith({
      where: { projectId: "p1", status: { in: ["OPEN", "PARK_PROPOSED"] } },
      data: { status: "CANCELLED" },
    });
    expect(emitAfterResponse).toHaveBeenCalledTimes(1);
  });

  it("does nothing when no driver is on", async () => {
    db.projectDriver.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      onDriChange(db, { projectId: "p1", previousDriId: "old", newDriId: "new" }),
    ).resolves.toBe(false);
    expect(db.driverQuestion.updateMany).not.toHaveBeenCalled();
    expect(emitAfterResponse).not.toHaveBeenCalled();
  });

  it("does nothing when the DRI did not change", async () => {
    await expect(
      onDriChange(db, { projectId: "p1", previousDriId: "same", newDriId: "same" }),
    ).resolves.toBe(false);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("tells nobody when the DRI was removed", async () => {
    db.projectDriver.updateMany.mockResolvedValue({ count: 1 });
    await onDriChange(db, { projectId: "p1", previousDriId: "old", newDriId: null });
    expect(emitAfterResponse).not.toHaveBeenCalled();
  });
});

describe("onProjectWorkspaceMove", () => {
  it("turns an enabled driver off as not eligible and cancels open questions", async () => {
    db.projectDriver.updateMany.mockResolvedValue({ count: 1 });
    await expect(onProjectWorkspaceMove(db, "p1")).resolves.toBe(true);
    expect(db.projectDriver.updateMany).toHaveBeenCalledWith({
      where: { projectId: "p1", enabled: true },
      data: { enabled: false, pausedReason: "not_eligible" },
    });
    expect(db.driverQuestion.updateMany).toHaveBeenCalled();
  });
});
