/**
 * `startDriverWork`: every limit of Agent PRD decision 5. Mocked Prisma.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

vi.mock("~/server/services/ai/requireAi", () => ({ isAiConfigured: () => true }));

import { startDriverWork, MAX_UNREVIEWED_RESULTS } from "../work";
import { DRIVER_DESK_SOURCE_TYPE } from "../toggle";

/* eslint-disable @typescript-eslint/no-explicit-any */
const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const DRI = "dri";
const ASSISTANT = "assistant-user";
const RUN = { id: "check-run", actionId: "desk-action", agent: { id: "agent", shadowUserId: ASSISTANT } };
const NOW = new Date("2026-12-16T08:00:00Z");

beforeEach(() => {
  mockReset(db);
  db.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) => fn(db)) as any);
  db.$queryRaw.mockResolvedValue([] as any);
  db.action.findUnique.mockImplementation(((args: { where: { id: string } }) =>
    Promise.resolve(
      args.where.id === "desk-action"
        ? { sourceType: DRIVER_DESK_SOURCE_TYPE }
        : { projectId: "p1", status: "ACTIVE", assignees: [] },
    )) as any);
  db.projectDriverDesk.findUnique.mockResolvedValue({ id: "desk", userId: DRI, workspaceId: "ws", actionId: "desk-action" } as any);
  db.notificationPreference.findFirst.mockResolvedValue(null);
  db.user.findUnique.mockResolvedValue({ timezone: "UTC" } as any);
  db.project.findFirst.mockResolvedValue({ id: "p1", workspaceId: "ws" } as any);
  db.projectDriverWork.count.mockResolvedValue(0);
  db.projectDriverWork.findMany.mockResolvedValue([]);
  db.agentRun.count.mockResolvedValue(0);
  db.action.create.mockResolvedValue({ id: "new-action" } as any);
  // enqueue: the Assistant is a run-eligible agent with no live run.
  db.externalAgent.findMany.mockResolvedValue([{ id: "agent", executor: "LOCAL_CLI" }] as any);
  db.agentRun.findMany.mockResolvedValue([]);
  db.agentRun.create.mockResolvedValue({ id: "work-run", agentId: "agent", executor: "LOCAL_CLI" } as any);
});

describe("startDriverWork", () => {
  it("creates an Action in the project, assigns the Assistant and starts its run for the DRI", async () => {
    const res = await startDriverWork(db, RUN, { projectId: "p1", title: "Draft the offer" }, NOW);
    expect(db.action.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: "Draft the offer", projectId: "p1", workspaceId: "ws" }) }),
    );
    expect(db.actionAssignee.createMany).toHaveBeenCalledWith({
      data: [{ actionId: "new-action", userId: ASSISTANT }],
      skipDuplicates: true,
    });
    // The Assistant's own executor (here local), requested by the DRI.
    expect(db.agentRun.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ requestedById: DRI, executor: "LOCAL_CLI" }) }),
    );
    expect(db.projectDriverWork.create).toHaveBeenCalledWith({
      data: { projectId: "p1", actionId: "new-action", runId: "work-run" },
    });
    expect(res).toMatchObject({ actionId: "new-action", created: true });
  });

  it("takes the project's row lock before it checks", async () => {
    await startDriverWork(db, RUN, { projectId: "p1", title: "x" }, NOW);
    expect(db.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(db.projectDriverWork.count.mock.invocationCallOrder[0]!);
  });

  it("refuses outside a project check", async () => {
    db.action.findUnique.mockResolvedValue({ sourceType: null } as any);
    await expect(startDriverWork(db, RUN, { projectId: "p1", title: "x" }, NOW)).rejects.toThrow(/only in a project check/);
  });

  it("refuses a project the desk does not drive", async () => {
    db.project.findFirst.mockResolvedValue(null);
    await expect(startDriverWork(db, RUN, { projectId: "p2", title: "x" }, NOW)).rejects.toThrow(/not a project you drive/);
    expect(db.action.create).not.toHaveBeenCalled();
  });

  it("refuses a second piece of work in the project on one day", async () => {
    db.projectDriverWork.count.mockResolvedValue(1);
    await expect(startDriverWork(db, RUN, { projectId: "p1", title: "x" }, NOW)).rejects.toThrow(/already started work/);
    expect(db.projectDriverWork.count).toHaveBeenCalledWith({
      where: { projectId: "p1", startedAt: { gte: new Date("2026-12-16T00:00:00.000Z") } },
    });
  });

  it(`refuses new work while ${MAX_UNREVIEWED_RESULTS} finished results are not reviewed`, async () => {
    db.projectDriverWork.findMany.mockResolvedValue([{ runId: "r1" }, { runId: "r2" }] as any);
    db.agentRun.count.mockResolvedValue(2);
    await expect(startDriverWork(db, RUN, { projectId: "p1", title: "x" }, NOW)).rejects.toThrow(/not reviewed/);
    expect(db.agentRun.count).toHaveBeenCalledWith({
      where: { id: { in: ["r1", "r2"] }, status: "SUCCEEDED", reviewedAt: null },
    });
  });

  it("allows work with one unreviewed result", async () => {
    db.projectDriverWork.findMany.mockResolvedValue([{ runId: "r1" }] as any);
    db.agentRun.count.mockResolvedValue(1);
    await expect(startDriverWork(db, RUN, { projectId: "p1", title: "x" }, NOW)).resolves.toBeTruthy();
  });

  it("joins an unassigned Action, or one of the DRI, without removing the DRI", async () => {
    db.action.findUnique.mockImplementation(((args: { where: { id: string } }) =>
      Promise.resolve(
        args.where.id === "desk-action"
          ? { sourceType: DRIVER_DESK_SOURCE_TYPE }
          : { projectId: "p1", status: "ACTIVE", assignees: [{ userId: DRI }] },
      )) as any);
    const res = await startDriverWork(db, RUN, { projectId: "p1", actionId: "a1" }, NOW);
    expect(res).toMatchObject({ actionId: "a1", created: false });
    expect(db.actionAssignee.deleteMany).not.toHaveBeenCalled();
    expect(db.actionAssignee.createMany).toHaveBeenCalledWith({ data: [{ actionId: "a1", userId: ASSISTANT }], skipDuplicates: true });
  });

  it("refuses an Action assigned to a person other than the DRI", async () => {
    db.action.findUnique.mockImplementation(((args: { where: { id: string } }) =>
      Promise.resolve(
        args.where.id === "desk-action"
          ? { sourceType: DRIVER_DESK_SOURCE_TYPE }
          : { projectId: "p1", status: "ACTIVE", assignees: [{ userId: DRI }, { userId: "andi" }] },
      )) as any);
    await expect(startDriverWork(db, RUN, { projectId: "p1", actionId: "a1" }, NOW)).rejects.toThrow(/someone other than the DRI/);
    expect(db.actionAssignee.createMany).not.toHaveBeenCalled();
  });

  it("refuses an Action in another project", async () => {
    db.action.findUnique.mockImplementation(((args: { where: { id: string } }) =>
      Promise.resolve(
        args.where.id === "desk-action"
          ? { sourceType: DRIVER_DESK_SOURCE_TYPE }
          : { projectId: "p9", status: "ACTIVE", assignees: [] },
      )) as any);
    await expect(startDriverWork(db, RUN, { projectId: "p1", actionId: "a1" }, NOW)).rejects.toThrow(/not in this project/);
  });

  it("records no work when no run could start", async () => {
    db.agentRun.findMany.mockResolvedValue([{ agentId: "agent" }] as any); // already live
    await expect(startDriverWork(db, RUN, { projectId: "p1", title: "x" }, NOW)).rejects.toThrow(/No run could start/);
    expect(db.projectDriverWork.create).not.toHaveBeenCalled();
  });
});
