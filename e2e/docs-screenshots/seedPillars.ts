import type { PrismaClient } from "@prisma/client";

/**
 * Three Pillars in the dev-fixture workspace, for the Pillars screenshots in
 * content/docs/plan/pillars.md. Only `npm run docs:screenshots` seeds them
 * (see ./global-setup.ts); the e2e global setup does not. They stay in the
 * local database after a run.
 *
 * Idempotent: stable ids, upserts throughout. Generic names only, never a
 * real workspace's.
 */
const PILLARS = [
  {
    key: "devops",
    name: "DevOps",
    color: "avatar-blue",
    description: "Production is healthy, deploys are boring and incidents are rare.",
    dri: "user",
  },
  {
    key: "go-to-market",
    name: "Go-to-market",
    color: "avatar-green",
    description: "The right people hear about the product and can buy it.",
    dri: "colleague",
  },
  {
    key: "customer-support",
    name: "Customer support",
    color: "avatar-orange",
    description: "Every question gets a correct answer within one working day.",
    dri: null,
  },
] as const;

export async function seedDocPillars(
  db: PrismaClient,
  fixture: { workspaceSlug: string; productSlug: string; userId: string; colleagueUserId: string; positionTitle: string; goalIds: { parent: number } },
) {
  const workspace = await db.workspace.findUniqueOrThrow({ where: { slug: fixture.workspaceSlug } });
  const product = await db.product.findFirstOrThrow({ where: { workspaceId: workspace.id, slug: fixture.productSlug } });

  const ids: Record<string, string> = {};
  for (const p of PILLARS) {
    const id = `${workspace.id}-docs-pillar-${p.key}`;
    const driUserId = p.dri === "user" ? fixture.userId : p.dri === "colleague" ? fixture.colleagueUserId : null;
    await db.tag.upsert({
      where: { id },
      update: { name: p.name, slug: p.key, color: p.color, description: p.description, category: "pillar", archivedAt: null, driUserId },
      create: {
        id,
        name: p.name,
        slug: p.key,
        color: p.color,
        description: p.description,
        category: "pillar",
        driUserId,
        workspaceId: workspace.id,
        createdById: fixture.userId,
      },
    });
    ids[p.key] = id;
  }

  // DevOps lists the fixture Position as accountable.
  const position = await db.position.findUnique({
    where: { workspaceId_title: { workspaceId: workspace.id, title: fixture.positionTitle } },
  });
  if (position) {
    await db.pillarPosition.upsert({
      where: { tagId_positionId: { tagId: ids.devops!, positionId: position.id } },
      update: {},
      create: { tagId: ids.devops!, positionId: position.id },
    });
  }

  // File some fixture work: a project, a goal and tickets under DevOps, one
  // ticket under Go-to-market.
  const project = await db.project.findFirst({ where: { workspaceId: workspace.id, slug: "goal-hierarchy-fixture" } });
  if (project) {
    await db.projectTag.upsert({
      where: { projectId_tagId: { projectId: project.id, tagId: ids.devops! } },
      update: {},
      create: { projectId: project.id, tagId: ids.devops! },
    });
  }
  await db.goalTag.upsert({
    where: { goalId_tagId: { goalId: fixture.goalIds.parent, tagId: ids.devops! } },
    update: {},
    create: { goalId: fixture.goalIds.parent, tagId: ids.devops! },
  });

  const tickets = await db.ticket.findMany({
    where: { productId: product.id, number: { in: [2, 3, 4, 5] } },
    select: { id: true, number: true },
  });
  for (const t of tickets) {
    const tagId = t.number === 5 ? ids["go-to-market"]! : ids.devops!;
    await db.ticketTag.upsert({
      where: { ticketId_tagId: { ticketId: t.id, tagId } },
      update: {},
      create: { ticketId: t.id, tagId },
    });
  }
}
