/**
 * Starting a GitHub App install: someone who may not connect GitHub to the
 * workspace or project they named is refused here, before the GitHub steps.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { auth, installTarget, canEdit } = vi.hoisted(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_PRIVATE_KEY = "key";
  process.env.GITHUB_APP_SLUG = "app";
  process.env.GITHUB_WEBHOOK_SECRET = "webhook";
  process.env.NEXTAUTH_URL = "https://app.example.test";
  return { auth: vi.fn(), installTarget: vi.fn(), canEdit: vi.fn() };
});

vi.mock("~/server/auth", () => ({ auth }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/services/github/installReturn", () => ({ resolveInstallTarget: installTarget }));
vi.mock("~/server/services/access", () => ({
  getProjectAccess: () => Promise.resolve({}),
  canEditProject: canEdit,
}));

import { GITHUB_INSTALL_COOKIE } from "~/server/services/github/installVerification";
import { GET } from "../authorize/route";

const start = (query: Record<string, string>) => {
  const url = new URL("https://app.example.test/api/auth/github/authorize");
  url.search = new URLSearchParams(query).toString();
  return GET(new NextRequest(url));
};

const location = (response: Response) => new URL(response.headers.get("location") ?? "");
const startsInstall = (response: Response) =>
  location(response).href.startsWith("https://github.com/apps/app/installations/new") &&
  (response.headers.get("set-cookie") ?? "").includes(`${GITHUB_INSTALL_COOKIE}=`);

beforeEach(() => {
  vi.resetAllMocks();
  auth.mockResolvedValue({ user: { id: "user-1" } });
  installTarget.mockResolvedValue({ status: "ok", slug: "acme" });
  canEdit.mockReturnValue(true);
});

describe("GitHub App install start", () => {
  it("sends an owner or admin of the workspace to GitHub", async () => {
    expect(startsInstall(await start({ workspaceId: "workspace-1" }))).toBe(true);
  });

  it("sends a person who can edit the project to GitHub", async () => {
    expect(startsInstall(await start({ projectId: "project-1" }))).toBe(true);
  });

  it("sends a workspace member who may not connect GitHub back to the workspace", async () => {
    installTarget.mockResolvedValue({ status: "forbidden", slug: "acme" });

    const response = await start({ workspaceId: "workspace-1" });

    expect(startsInstall(response)).toBe(false);
    expect(location(response).pathname).toBe("/w/acme/settings");
    expect(location(response).searchParams.get("github")).toBe("forbidden");
  });

  it("refuses a workspace the person is not in", async () => {
    installTarget.mockResolvedValue({ status: "not_member" });

    const response = await start({ workspaceId: "workspace-2" });

    expect(startsInstall(response)).toBe(false);
    expect(location(response).searchParams.get("error")).toBe("Not a member of the target workspace");
  });

  it("refuses a project the person cannot edit", async () => {
    canEdit.mockReturnValue(false);

    const response = await start({ projectId: "project-1" });

    expect(startsInstall(response)).toBe(false);
    expect(location(response).searchParams.get("error")).toBe("You can't connect GitHub to that project");
  });
});
