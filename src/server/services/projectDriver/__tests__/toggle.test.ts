/**
 * The project driver switch: who may turn it on and off, and why it refuses.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

const assertWorkspaceRole = vi.fn();
vi.mock("~/server/services/access/resolvers/workspaceResolver", () => ({
  assertWorkspaceRole: (...args: unknown[]) => assertWorkspaceRole(...args),
}));

import {
  disableDriver,
  enableDriver,
  MAX_DRIVEN_PROJECTS,
  whyDriverCannotStart,
} from "../toggle";

const DRI = "user-dri";
const OTHER = "user-other";
const ASSISTANT_USER = "user-assistant";
const PROJECT = "project-1";
const WS = "ws-1";

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

/* eslint-disable @typescript-eslint/no-explicit-any */
function project(overrides: Record<string, unknown> = {}) {
  db.project.findUnique.mockResolvedValue({
    id: PROJECT,
    driId: DRI,
    status: "ACTIVE",
    workspaceId: WS,
    driver: { id: "drv" },
    ...overrides,
  } as any);
  db.project.findUniqueOrThrow.mockResolvedValue({ workspaceId: WS } as any);
}

function eligibleAssistant() {
  db.assistant.findFirst.mockResolvedValue({ externalAgentId: "agent-1" } as any);
  db.externalAgent.findUnique.mockResolvedValue({ shadowUserId: ASSISTANT_USER } as any);
  db.externalAgent.findUniqueOrThrow.mockResolvedValue({ shadowUserId: ASSISTANT_USER } as any);
  db.workspaceUser.findFirst.mockResolvedValue({ id: "wu" } as any);
}

beforeEach(() => {
  mockReset(db);
  // Not an Assistant's shadow user unless a test says so.
  db.externalAgent.findFirst.mockResolvedValue(null);
  db.projectDriver.count.mockResolvedValue(0);
  db.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) => fn(db)) as any);
  db.projectDriverDesk.findUnique.mockResolvedValue({ id: "desk" } as any);
  db.$queryRaw.mockResolvedValue([] as any);
  db.projectDriver.upsert.mockResolvedValue({ enabled: true } as any);
  db.projectDriver.update.mockResolvedValue({ enabled: false } as any);
  project();
  eligibleAssistant();
});

describe("enableDriver", () => {
  it("lets the DRI turn it on and stores it", async () => {
    await expect(enableDriver(db, DRI, PROJECT)).resolves.toEqual({ enabled: true });
    expect(db.projectDriver.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: PROJECT } }),
    );
  });

  it("makes the desk and its standing Action on first need", async () => {
    db.projectDriverDesk.findUnique.mockResolvedValue(null);
    db.action.create.mockResolvedValue({ id: "act-1" } as any);
    await enableDriver(db, DRI, PROJECT);
    expect(db.action.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceType: "project_driver_desk",
          createdById: DRI,
          assignees: { create: { userId: ASSISTANT_USER } },
        }),
      }),
    );
    expect(db.projectDriverDesk.create).toHaveBeenCalledWith({
      data: { userId: DRI, workspaceId: WS, actionId: "act-1" },
    });
  });

  it("refuses when the DRI changed while the request was in flight", async () => {
    // First read (eligibility) sees the caller as DRI; the read under the lock does not.
    db.project.findUnique
      .mockResolvedValueOnce({ id: PROJECT, driId: DRI, status: "ACTIVE", workspaceId: WS } as any)
      .mockResolvedValueOnce({ driId: OTHER, status: "ACTIVE", workspaceId: WS } as any);
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/Only the project's DRI/);
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(db.projectDriver.upsert).not.toHaveBeenCalled();
  });

  it("counts the limit again under the lock", async () => {
    db.projectDriver.count
      .mockResolvedValueOnce(MAX_DRIVEN_PROJECTS - 1)
      .mockResolvedValueOnce(MAX_DRIVEN_PROJECTS);
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/most for one person/);
    expect(db.projectDriver.upsert).not.toHaveBeenCalled();
  });

  it("refuses when the Assistant left the workspace while the request was in flight", async () => {
    db.workspaceUser.findFirst.mockResolvedValueOnce({ id: "wu" } as any).mockResolvedValueOnce(null);
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/not joined/);
    expect(db.projectDriver.upsert).not.toHaveBeenCalled();
  });

  it("refuses when the project moved workspace while the request was in flight", async () => {
    db.project.findUnique
      .mockResolvedValueOnce({ id: PROJECT, driId: DRI, status: "ACTIVE", workspaceId: WS } as any)
      .mockResolvedValueOnce({ driId: DRI, status: "ACTIVE", workspaceId: "ws-2" } as any);
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/moved to another workspace/);
    expect(db.projectDriver.upsert).not.toHaveBeenCalled();
  });

  it("refuses an Assistant", async () => {
    db.externalAgent.findFirst.mockResolvedValue({ id: "agent-1" } as any);
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/Only a person/);
    expect(db.projectDriver.upsert).not.toHaveBeenCalled();
  });

  it("refuses a member who is not the DRI", async () => {
    await expect(enableDriver(db, OTHER, PROJECT)).rejects.toThrow(/Only the project's DRI/);
  });

  it("refuses a project with no DRI", async () => {
    project({ driId: null });
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/no DRI/);
  });

  it("refuses a project that is not active", async () => {
    project({ status: "COMPLETED" });
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/active project/);
  });

  it("refuses when the DRI has no Assistant", async () => {
    db.assistant.findFirst.mockResolvedValue(null);
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/no Assistant/);
  });

  it("refuses when the Assistant has not joined the workspace", async () => {
    db.workspaceUser.findFirst.mockResolvedValue(null);
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/not joined/);
  });

  it(`refuses an eleventh project (limit ${MAX_DRIVEN_PROJECTS})`, async () => {
    db.projectDriver.count.mockResolvedValue(MAX_DRIVEN_PROJECTS);
    await expect(enableDriver(db, DRI, PROJECT)).rejects.toThrow(/most for one person/);
  });

  it("says why before anyone clicks", async () => {
    project({ status: "ON_HOLD" });
    await expect(whyDriverCannotStart(db, DRI, PROJECT)).resolves.toMatch(/active project/);
  });
});

describe("disableDriver", () => {
  it("lets the DRI turn it off, under the project lock", async () => {
    await disableDriver(db, DRI, PROJECT);
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(db.projectDriver.update).toHaveBeenCalled();
  });

  it("lets a workspace admin turn it off", async () => {
    assertWorkspaceRole.mockResolvedValue("admin");
    await disableDriver(db, OTHER, PROJECT);
    expect(db.projectDriver.update).toHaveBeenCalled();
  });

  it("refuses a member who is neither DRI nor admin", async () => {
    assertWorkspaceRole.mockRejectedValue(new Error("FORBIDDEN"));
    await expect(disableDriver(db, OTHER, PROJECT)).rejects.toThrow(/DRI or a workspace admin/);
  });

  it("refuses an Assistant", async () => {
    db.externalAgent.findFirst.mockResolvedValue({ id: "agent-1" } as any);
    await expect(disableDriver(db, DRI, PROJECT)).rejects.toThrow(/Only a person/);
  });
});
