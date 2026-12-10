import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { App } from "octokit";
import { z } from "zod";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { githubIntegrationService } from "~/server/services/github-integration";
import { isGithubAppConfigured } from "~/server/services/github/connectionState";
import {
  findOwnedProjectInstallation,
  toSelectableRepository,
} from "~/server/services/github/pendingProjectIntegration";

const completeSchema = z.object({
  integrationId: z.string().min(1),
  repositoryId: z.number().int().positive(),
});

/**
 * The installation behind one of the caller's own project integrations, with
 * the repositories it can reach. Null when the integration is not the caller's.
 */
async function loadInstallation(userId: string, integrationId: string) {
  const owned = await findOwnedProjectInstallation(db, userId, integrationId);
  if (!owned) return null;

  const app = new App({
    appId: process.env.GITHUB_APP_ID!,
    privateKey: process.env.GITHUB_PRIVATE_KEY!,
  });
  const octokit = await app.getInstallationOctokit(owned.installationId);
  // Every page: an organisation-wide install often reaches more than 100.
  const repositories = await octokit.paginate(
    octokit.rest.apps.listReposAccessibleToInstallation,
    { installation_id: owned.installationId, per_page: 100 },
  );
  return { ...owned, octokit, repositories };
}

/** The repositories the caller can choose from for one of their integrations. */
export async function GET(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!isGithubAppConfigured()) {
      return NextResponse.json({ error: "GitHub is not set up" }, { status: 503 });
    }

    const integrationId = request.nextUrl.searchParams.get("integrationId");
    const installation = integrationId
      ? await loadInstallation(session.user.id, integrationId)
      : null;
    if (!installation) {
      return NextResponse.json({ error: "Integration not found" }, { status: 404 });
    }

    return NextResponse.json({
      integrationId: installation.integrationId,
      availableRepositories: installation.repositories.map(toSelectableRepository),
    });
  } catch (error) {
    console.error("GitHub repository list error:", error);
    return NextResponse.json(
      { error: "Could not load repositories" },
      { status: 500 },
    );
  }
}

/** Save the repository the caller chose for one of their integrations. */
export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!isGithubAppConfigured()) {
      return NextResponse.json({ error: "GitHub is not set up" }, { status: 503 });
    }

    const parsed = completeSchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }
    const { integrationId, repositoryId } = parsed.data;

    const installation = await loadInstallation(session.user.id, integrationId);
    if (!installation) {
      return NextResponse.json({ error: "Integration not found" }, { status: 404 });
    }

    const selectedRepository = installation.repositories.find(
      (repo) => repo.id === repositoryId,
    );
    if (!selectedRepository) {
      return NextResponse.json({ error: "Repository not found" }, { status: 400 });
    }

    // Everything stored comes from GitHub, asked for here: the account, the
    // permissions and a fresh installation token.
    const [details, token] = await Promise.all([
      installation.octokit.rest.apps.getInstallation({
        installation_id: installation.installationId,
      }),
      installation.octokit.rest.apps.createInstallationAccessToken({
        installation_id: installation.installationId,
      }),
    ]);

    await githubIntegrationService.updateGithubIntegration(
      session.user.id,
      installation.integrationId,
      {
        accessToken: token.data.token,
        scopes: details.data.permissions ? Object.keys(details.data.permissions) : [],
        githubUser: details.data.account ?? {},
        selectedRepository,
        installationId: installation.installationId,
      },
    );

    return NextResponse.json({
      success: true,
      integrationId: installation.integrationId,
    });
  } catch (error) {
    console.error("GitHub OAuth completion error:", error);
    return NextResponse.json(
      { error: "Could not connect the repository" },
      { status: 500 },
    );
  }
}
