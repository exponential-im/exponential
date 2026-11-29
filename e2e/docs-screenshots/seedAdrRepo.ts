import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

/**
 * One example repository, `acme/platform`, with three ADRs, enrolled in the
 * dev-fixture workspace's Decision Log. The Decisions docs page describes
 * ADRs from repositories (the Code source, repository groups, ADR prefixes),
 * so its screenshot needs one. Only `npm run docs:screenshots` seeds it (see
 * ./global-setup.ts); the e2e global setup does not. It stays in the local
 * database after a run.
 *
 * The repository is never synced: its integration is an inert placeholder
 * (provider "docs-fixture", status INACTIVE) that no GitHub code path selects,
 * and the ADR sync config is disabled with no integration, which the
 * scheduler skips (src/server/services/adrSync/scheduler.ts).
 *
 * Idempotent: stable ids, upserts throughout. Generic names only.
 */
const ADRS = [
  {
    number: 1,
    slug: "release-weekly-from-a-release-branch",
    title: "Release weekly from a release branch",
    status: "SUPERSEDED",
    decidedAt: "2026-03-02",
    body: "We cut a release branch every Monday and deploy it on Thursday.",
  },
  {
    number: 2,
    slug: "keep-secrets-in-the-cloud-secret-manager",
    title: "Keep secrets in the cloud provider's secret manager",
    status: "ACCEPTED",
    decidedAt: "2026-04-14",
    body: "Services read secrets at start-up from the secret manager. No secret is stored in the repository.",
  },
  {
    number: 3,
    slug: "deploy-every-merge-behind-feature-flags",
    title: "Deploy every merge to main behind feature flags",
    status: "ACCEPTED",
    decidedAt: "2026-06-08",
    body: "Supersedes ADR-0001. Every merge to main deploys. Unfinished work stays behind a feature flag.",
  },
] as const;

export async function seedDocAdrRepo(
  db: PrismaClient,
  fixture: { workspaceSlug: string; productSlug: string; userId: string },
) {
  const workspace = await db.workspace.findUniqueOrThrow({ where: { slug: fixture.workspaceSlug } });
  const product = await db.product.findFirstOrThrow({ where: { workspaceId: workspace.id, slug: fixture.productSlug } });
  const prefix = `${workspace.id}-docs-adr`;

  const integration = await db.integration.upsert({
    where: { id: `${prefix}-integration` },
    update: { status: "INACTIVE" },
    create: {
      id: `${prefix}-integration`,
      name: "Docs example repository (never synced)",
      type: "docs-fixture",
      provider: "docs-fixture",
      status: "INACTIVE",
      workspaceId: workspace.id,
      userId: fixture.userId,
    },
  });

  const repository = await db.workspaceRepository.upsert({
    where: { id: `${prefix}-repo` },
    update: { productId: product.id },
    create: {
      id: `${prefix}-repo`,
      workspaceId: workspace.id,
      integrationId: integration.id,
      owner: "acme",
      name: "platform",
      fullName: "acme/platform",
      productId: product.id,
      syncStatus: "synced",
      lastSyncedAt: new Date("2026-06-08T00:00:00Z"),
      addedById: fixture.userId,
    },
  });

  await db.adrSyncConfig.upsert({
    where: { workspaceId_repositoryId: { workspaceId: workspace.id, repositoryId: repository.id } },
    update: { enabled: false, integrationId: null },
    create: {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      shortCode: "PLAT",
      enabled: false,
      integrationId: null,
      createdById: fixture.userId,
    },
  });

  const ids: Record<number, string> = {};
  for (const adr of ADRS) {
    const path = `docs/adr/${String(adr.number).padStart(4, "0")}-${adr.slug}.md`;
    const body = `# ${adr.number}. ${adr.title}\n\nStatus: ${adr.status.toLowerCase()}\n\n${adr.body}\n`;
    const data = {
      number: adr.number,
      slug: adr.slug,
      title: adr.title,
      status: adr.status,
      statusRaw: adr.status.toLowerCase(),
      decidedAt: new Date(`${adr.decidedAt}T00:00:00Z`),
      body,
      contentHash: createHash("sha256").update(body).digest("hex"),
      lastSeenSha: "0000000000000000000000000000000000000000",
      deletedAt: null,
    };
    const doc = await db.adrDocument.upsert({
      where: { repositoryId_path: { repositoryId: repository.id, path } },
      update: data,
      create: { repositoryId: repository.id, path, ...data },
    });
    ids[adr.number] = doc.id;
  }

  // ADR 3 supersedes ADR 1.
  await db.adrLink.upsert({
    where: { fromId_toId_type: { fromId: ids[3]!, toId: ids[1]!, type: "SUPERSEDES" } },
    update: {},
    create: { fromId: ids[3]!, toId: ids[1]!, type: "SUPERSEDES" },
  });
}
