import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { canEditProject, getProjectAccess } from "~/server/services/access";
import { resolveInstallTarget } from "~/server/services/github/installReturn";
import { workspaceGithubSettingsPath } from "~/lib/github/installResult";
import { isGithubAppConfigured } from "~/server/services/github/connectionState";
import {
  GITHUB_INSTALL_COOKIE,
  GITHUB_INSTALL_COOKIE_MAX_AGE_SECONDS,
  GITHUB_INSTALL_COOKIE_PATH,
  encodePendingInstall,
  newInstallNonce,
} from "~/server/services/github/installVerification";
import { z } from "zod";

const authorizeSchema = z.object({
  projectId: z.string().optional(),
  workspaceId: z.string().optional(),
  redirectUrl: z.string().url().optional(),
});

const BASE_URL = process.env.NEXTAUTH_URL || "http://localhost:3000";

/** The account integrations page, showing a message written in this file. */
function accountErrorUrl(message: string): string {
  return `${BASE_URL}/settings/integrations?error=${encodeURIComponent(message)}`;
}

/**
 * Where to send someone who may not connect GitHub to what they named, or null
 * when they may. The callback checks the same again: this check only saves the
 * person the GitHub steps before a refusal.
 */
async function refusalUrl(
  userId: string,
  target: { projectId?: string; workspaceId?: string },
): Promise<string | null> {
  if (target.workspaceId) {
    const install = await resolveInstallTarget(db, target.workspaceId, userId);
    if (install.status === "not_member") {
      return accountErrorUrl("Not a member of the target workspace");
    }
    if (install.status === "forbidden") {
      return `${BASE_URL}${workspaceGithubSettingsPath(install.slug, "forbidden")}`;
    }
  }
  if (target.projectId) {
    const access = await getProjectAccess(db, userId, target.projectId);
    if (!canEditProject(access)) {
      return accountErrorUrl("You can't connect GitHub to that project");
    }
  }
  return null;
}

export async function GET(request: NextRequest) {
  try {
    // Get current session
    const session = await auth();

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // L1 prerequisite: can't start an install without the GitHub App
    // registered. Degrade gracefully instead of sending the user to a broken
    // github.com/apps/your-app-name URL.
    if (!isGithubAppConfigured()) {
      return NextResponse.redirect(
        `${BASE_URL}/integrations?error=github_not_configured`,
      );
    }

    const { searchParams } = new URL(request.url);
    const params = Object.fromEntries(searchParams);

    const { projectId, workspaceId, redirectUrl } =
      authorizeSchema.parse(params);

    const refusal = await refusalUrl(session.user.id, { projectId, workspaceId });
    if (refusal) return NextResponse.redirect(refusal);

    // Create state parameter to maintain context. `workspaceId` is what makes
    // the install round-trip back to the originating workspace (ADR-0020).
    // The nonce ties the callback to this browser: it also goes in an httpOnly
    // cookie, and the callback requires the two to match.
    const nonce = newInstallNonce();
    const state = Buffer.from(
      JSON.stringify({
        userId: session.user.id,
        projectId,
        workspaceId,
        redirectUrl,
        timestamp: Date.now(),
        nonce,
      }),
    ).toString("base64");

    // Redirect to GitHub App installation, carrying state through the install.
    const appSlug = process.env.GITHUB_APP_SLUG!;
    const installUrl = new URL(
      `https://github.com/apps/${appSlug}/installations/new`,
    );
    installUrl.searchParams.set("state", state);

    // The install round-trips back to our setup-url (the callback route).
    const response = NextResponse.redirect(installUrl.toString());
    response.cookies.set(
      GITHUB_INSTALL_COOKIE,
      encodePendingInstall({ nonce, userId: session.user.id }),
      {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        // Lax still rides GitHub's top-level redirect back to the callback.
        sameSite: "lax",
        path: GITHUB_INSTALL_COOKIE_PATH,
        maxAge: GITHUB_INSTALL_COOKIE_MAX_AGE_SECONDS,
      },
    );
    return response;
  } catch (error) {
    console.error("GitHub OAuth authorization error:", error);
    return NextResponse.json(
      { error: "Failed to initiate GitHub authorization" },
      { status: 500 },
    );
  }
}
