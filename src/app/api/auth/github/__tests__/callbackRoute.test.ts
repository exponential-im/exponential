/**
 * The GitHub App callback: what it saves, what it refuses, and that every way
 * out ends the install that was started.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { auth, upsert, createIntegration, userCanAccess, projectAccess } = vi.hoisted(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_PRIVATE_KEY = "key";
  process.env.GITHUB_APP_SLUG = "app";
  process.env.GITHUB_WEBHOOK_SECRET = "webhook";
  process.env.GITHUB_APP_CLIENT_ID = "client";
  process.env.GITHUB_APP_CLIENT_SECRET = "secret";
  process.env.NEXTAUTH_URL = "https://app.example.test";
  return {
    auth: vi.fn(),
    upsert: vi.fn(),
    createIntegration: vi.fn(),
    userCanAccess: vi.fn(),
    projectAccess: vi.fn(),
  };
});

vi.mock("~/server/auth", () => ({ auth }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/services/github-integration", () => ({
  githubIntegrationService: {
    upsertWorkspaceInstallation: upsert,
    createGitHubIntegration: createIntegration,
  },
}));
vi.mock("~/server/services/github/installReturn", () => ({
  resolveInstallReturnPath: () => Promise.resolve(null),
  resolveInstallTarget: () => Promise.resolve({ status: "ok", slug: "acme" }),
}));
vi.mock("~/server/services/access", () => ({
  getProjectAccess: vi.fn(),
  canEditProject: projectAccess,
}));
vi.mock("~/server/services/github/installVerification", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/services/github/installVerification")>()),
  userCanAccessInstallation: userCanAccess,
}));
vi.mock("octokit", () => ({
  App: class {
    getInstallationOctokit = () =>
      Promise.resolve({
        rest: {
          apps: {
            getInstallation: () =>
              Promise.resolve({ data: { account: { login: "acme" }, permissions: { issues: "read" } } }),
            listReposAccessibleToInstallation: () => Promise.resolve({ data: { repositories: [] } }),
            createInstallationAccessToken: () => Promise.resolve({ data: { token: "ghs_live_token" } }),
          },
        },
      });
  },
}));

import {
  GITHUB_INSTALL_COOKIE,
  decodePendingInstall,
  encodePendingInstall,
  type PendingInstall,
} from "~/server/services/github/installVerification";
import { GET } from "../callback/route";

const stateOf = (context: Record<string, string>) =>
  Buffer.from(JSON.stringify({ nonce: "nonce-1", ...context })).toString("base64");

/** GitHub sends the browser back with these query values. */
function callback(
  query: Record<string, string>,
  pending: Partial<PendingInstall> | null = {},
  context: Record<string, string> = { workspaceId: "workspace-1" },
) {
  const url = new URL("https://app.example.test/api/auth/github/callback");
  url.search = new URLSearchParams({ state: stateOf(context), ...query }).toString();
  const request = new NextRequest(url);
  // Set here and not as a header: the unit setup's DOM drops a `cookie` header.
  if (pending) {
    request.cookies.set(
      GITHUB_INSTALL_COOKIE,
      encodePendingInstall({ nonce: "nonce-1", userId: "user-1", ...pending }),
    );
  }
  return GET(request);
}

/** The way back from GitHub's OAuth step, where only the cookie names the installation. */
const afterOAuth = (installationId: string, context?: Record<string, string>) =>
  callback({ code: "code" }, { installationId }, context);

/** The message the integrations page shows, or null. */
const errorShown = (response: Response) =>
  new URL(response.headers.get("location") ?? "").searchParams.get("error");

const dropsCookie = (response: Response) =>
  (response.headers.get("set-cookie") ?? "").includes(`${GITHUB_INSTALL_COOKIE}=;`);

beforeEach(() => {
  vi.resetAllMocks();
  auth.mockResolvedValue({ user: { id: "user-1" } });
  userCanAccess.mockResolvedValue(true);
  projectAccess.mockReturnValue(true);
  createIntegration.mockResolvedValue({ id: "integration-1" });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("GitHub App callback", () => {
  it("asks GitHub who the person is before it saves anything", async () => {
    const response = await callback({ installation_id: "101" });

    expect(response.headers.get("location")).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize/);
    const cookie = /gh_install_pending=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
    expect(decodePendingInstall(cookie)).toMatchObject({ nonce: "nonce-1", installationId: "101" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("saves the installation that the cookie names once GitHub confirms it", async () => {
    const response = await afterOAuth("102");

    expect(userCanAccess).toHaveBeenCalledWith(expect.objectContaining({ installationId: "102", code: "code" }));
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ installationId: 102, workspaceId: "workspace-1" }));
    expect(dropsCookie(response)).toBe(true);
  });

  it.each([
    ["was not started in this browser", () => callback({ installation_id: "103", code: "code" }, null)],
    ["was started by another user", () => callback({ installation_id: "103", code: "code" }, { userId: "user-2" })],
    ["carries another nonce", () => callback({ installation_id: "103", code: "code" }, { nonce: "nonce-2" })],
  ])("refuses an install that %s", async (_name, request) => {
    const response = await request();

    expect(errorShown(response)).toBe("Start the GitHub connection from Exponential and try again");
    expect(userCanAccess).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(dropsCookie(response)).toBe(true);
  });

  it("refuses an installation the person cannot use", async () => {
    userCanAccess.mockResolvedValue(false);

    const response = await afterOAuth("104");

    expect(errorShown(response)).toBe("Your GitHub account can't use that installation");
    expect(upsert).not.toHaveBeenCalled();
    expect(dropsCookie(response)).toBe(true);
  });

  it("ends the install when the person says no to GitHub", async () => {
    const response = await callback({ error: "access_denied" }, { installationId: "105" });

    expect(errorShown(response)).toBe("GitHub reported that the install did not complete");
    expect(dropsCookie(response)).toBe(true);
  });

  it("ends the install when saving fails, and saves it on the next try", async () => {
    upsert.mockRejectedValueOnce(new Error("the database is away"));
    const failed = await afterOAuth("106");
    expect(errorShown(failed)).toBe("GitHub couldn't be connected. Please try again.");
    expect(dropsCookie(failed)).toBe(true);

    await afterOAuth("106");

    expect(upsert).toHaveBeenCalledTimes(2);
  });

  it("sends the project page the integration's id and no token", async () => {
    const response = await afterOAuth("107", { projectId: "project-1" });

    const location = response.headers.get("location") ?? "";
    expect(new URL(location).searchParams.get("github_integration")).toBe("integration-1");
    expect(location).not.toContain("github_auth");
    expect(decodeURIComponent(location)).not.toContain("ghs_live_token");
  });

  it("does not connect a project the person cannot edit", async () => {
    projectAccess.mockReturnValue(false);

    const response = await afterOAuth("108", { projectId: "project-1" });

    expect(errorShown(response)).toBe("You can't connect GitHub to that project");
    expect(createIntegration).not.toHaveBeenCalled();
  });
});
