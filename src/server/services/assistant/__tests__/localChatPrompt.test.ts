import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

const { loadScopeInstructions } = vi.hoisted(() => ({ loadScopeInstructions: vi.fn() }));
vi.mock("~/server/services/agentGuidance", () => ({
  loadScopeInstructions,
  assembleLoadedScope: () => "<scope instructions>",
}));
vi.mock("~/server/services/agentRuns/dispatch", () => ({
  buildPersonaMessage: ({ name }: { name: string }) => `# Your Identity\nName: ${name}`,
}));

import { buildLocalChatPrompt } from "../localChatPrompt";

const assistant = { name: "Aria", emoji: null, personality: "", instructions: null, userContext: null };
const NOW = new Date("2026-12-17T12:00:00Z");

describe("buildLocalChatPrompt", () => {
  const db = mockDeep<PrismaClient>();

  beforeEach(() => {
    db.user.findUnique.mockResolvedValue({ timezone: "Europe/Berlin" } as never);
    loadScopeInstructions.mockResolvedValue({
      workspace: { id: "ws_1", slug: "acme", name: "Acme", type: "team", description: null, aiInstructions: null },
      project: { id: "proj_1", name: "Launch", productId: null, aiInstructions: null },
    });
  });

  it("starts with who the Assistant is and carries the same context as a hosted turn", async () => {
    const prompt = await buildLocalChatPrompt(db, {
      userId: "user_1",
      assistant,
      workspaceId: "ws_1",
      projectId: "proj_1",
      timezone: "America/New_York",
      now: NOW,
    });

    expect(prompt.startsWith("# Your Identity\nName: Aria")).toBe(true);
    expect(prompt).toContain("You cannot complete, cancel or delete an Action");
    // The saved zone wins over the browser's, as in the stream route.
    expect(prompt).toContain("Their time zone is Europe/Berlin, saved in their profile");
    expect(prompt).toContain('Current workspace: "Acme" (id ws_1, slug acme, type team)');
    expect(prompt).toContain('Current project: "Launch" (id proj_1)');
    expect(prompt.endsWith("<scope instructions>")).toBe(true);
  });

  it("reads the scope as the person, and fails when they may not see it", async () => {
    loadScopeInstructions.mockRejectedValue(new Error("You do not have access to this workspace"));

    await expect(
      buildLocalChatPrompt(db, { userId: "user_1", assistant, workspaceId: "ws_2", now: NOW }),
    ).rejects.toThrow("You do not have access to this workspace");
    expect(loadScopeInstructions).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({ userId: "user_1", workspaceId: "ws_2" }),
    );
  });

  it("works with no workspace and no project", async () => {
    loadScopeInstructions.mockResolvedValue({ workspace: null, project: null });

    const prompt = await buildLocalChatPrompt(db, { userId: "user_1", assistant, now: NOW });

    expect(prompt).not.toContain("Current workspace");
  });
});
