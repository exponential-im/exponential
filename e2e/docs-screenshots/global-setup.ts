/**
 * Global setup for `npm run docs:screenshots`: the e2e setup (seed, session),
 * then the docs-only data the screenshots need: Pillars (./seedPillars.ts) and an
 * example ADR repository for the Decision Log (./seedAdrRepo.ts).
 */
import e2eGlobalSetup from "../global-setup";
import { loadFixture } from "../fixture-data";
import { loadDevEnvOrThrow } from "../../scripts/dev-fixture/env";

export default async function docsGlobalSetup() {
  await e2eGlobalSetup();
  loadDevEnvOrThrow();
  const { PrismaClient } = await import("@prisma/client");
  const { seedDocPillars } = await import("./seedPillars");
  const { seedDocAdrRepo } = await import("./seedAdrRepo");
  const db = new PrismaClient();
  try {
    const fixture = loadFixture();
    await seedDocPillars(db, fixture);
    await seedDocAdrRepo(db, fixture);
  } finally {
    await db.$disconnect();
  }
}
