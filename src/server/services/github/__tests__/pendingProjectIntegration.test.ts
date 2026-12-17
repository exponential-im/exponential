/**
 * Choosing a repository for a project integration: only the caller's own
 * integration is found, and what goes to the browser carries no token.
 */
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { mockDeep } from "vitest-mock-extended";
import {
  findOwnedProjectInstallation,
  installationIdFromCredentials,
  toSelectableRepository,
} from "../pendingProjectIntegration";

const metadata = (value: unknown) => ({ keyType: "github_metadata", key: JSON.stringify(value) });

describe("installationIdFromCredentials", () => {
  it("reads the id from the metadata row", () => {
    expect(
      installationIdFromCredentials([{ keyType: "access_token", key: "x" }, metadata({ installationId: 42 })]),
    ).toBe(42);
  });

  it.each([
    ["no metadata row", [{ keyType: "access_token", key: "x" }]],
    ["no id", [metadata({})]],
    ["an id that is not a number", [metadata({ installationId: "abc" })]],
    ["a negative id", [metadata({ installationId: -1 })]],
    ["metadata that is not JSON", [{ keyType: "github_metadata", key: "{" }]],
  ])("is null for %s", (_name, credentials) => {
    expect(installationIdFromCredentials(credentials)).toBeNull();
  });
});

describe("findOwnedProjectInstallation", () => {
  const onProject = (createdById: string) => {
    const db = mockDeep<PrismaClient>();
    db.integration.findFirst.mockResolvedValue({
      id: "int-1",
      credentials: [metadata({ installationId: 42 })],
      workflows: [{ projectId: "project-1" }],
    } as never);
    db.project.findUnique.mockResolvedValue({
      createdById,
      teamId: null,
      workspaceId: null,
      isPublic: false,
      isRestricted: false,
    } as never);
    db.projectMember.findFirst.mockResolvedValue(null);
    return db;
  };

  it("is found while the caller can edit the project that uses it", async () => {
    expect(await findOwnedProjectInstallation(onProject("user-1"), "user-1", "int-1")).toEqual({
      integrationId: "int-1",
      installationId: 42,
    });
  });

  it("is null once the caller can no longer edit that project", async () => {
    expect(await findOwnedProjectInstallation(onProject("user-2"), "user-1", "int-1")).toBeNull();
  });

  it("looks the integration up by its owner", async () => {
    const db = mockDeep<PrismaClient>();
    db.integration.findFirst.mockResolvedValue({
      id: "int-1",
      credentials: [metadata({ installationId: 42 })],
      workflows: [],
    } as never);

    expect(await findOwnedProjectInstallation(db, "user-1", "int-1")).toEqual({
      integrationId: "int-1",
      installationId: 42,
    });
    expect(db.integration.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "int-1", userId: "user-1", provider: "github" } }),
    );
  });

  it("is null for an integration that is not the caller's", async () => {
    const db = mockDeep<PrismaClient>();
    db.integration.findFirst.mockResolvedValue(null);
    expect(await findOwnedProjectInstallation(db, "user-2", "int-1")).toBeNull();
  });

  it("is null when the integration has no installation", async () => {
    const db = mockDeep<PrismaClient>();
    db.integration.findFirst.mockResolvedValue({ id: "int-1", credentials: [], workflows: [] } as never);
    expect(await findOwnedProjectInstallation(db, "user-1", "int-1")).toBeNull();
  });
});

describe("toSelectableRepository", () => {
  it("keeps only what the picker shows", () => {
    const repo = {
      id: 1,
      name: "app",
      full_name: "acme/app",
      html_url: "https://github.com/acme/app",
      private: true,
      language: "TypeScript",
      description: null,
      permissions: { admin: true },
      clone_url: "https://github.com/acme/app.git",
    };
    expect(toSelectableRepository(repo)).toEqual({
      id: 1,
      name: "app",
      full_name: "acme/app",
      html_url: "https://github.com/acme/app",
      private: true,
      language: "TypeScript",
      description: null,
    });
  });
});
