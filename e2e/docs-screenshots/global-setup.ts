/**
 * Global setup for `npm run docs:screenshots`: the e2e setup (seed, session),
 * then the docs-only Pillars (./seedPillars.ts) that the Pillars screenshots need.
 */
import e2eGlobalSetup from "../global-setup";
import { loadFixture } from "../fixture-data";
import { loadDevEnvOrThrow } from "../../scripts/dev-fixture/env";

export default async function docsGlobalSetup() {
  await e2eGlobalSetup();
  loadDevEnvOrThrow();
  const { PrismaClient } = await import("@prisma/client");
  const { seedDocPillars } = await import("./seedPillars");
  const db = new PrismaClient();
  try {
    await seedDocPillars(db, loadFixture());
  } finally {
    await db.$disconnect();
  }
}
