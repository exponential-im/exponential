import type { PrismaClient } from "@prisma/client";

const DEFAULT_BOT_EMAIL = "errol@bots.exponential.im";
const DEFAULT_BOT_NAME = "Errol";

/**
 * Who Errol is: the system user that authors every machine-filed ticket
 * (Sentry and GlitchTip alerts, client errors, handled-error reports). The
 * email is the identity; `SENTRY_BOT_EMAIL` overrides it per deployment.
 */
export function errolIdentity(): { email: string; name: string } {
  return {
    email: process.env.SENTRY_BOT_EMAIL ?? DEFAULT_BOT_EMAIL,
    name: process.env.SENTRY_BOT_NAME ?? DEFAULT_BOT_NAME,
  };
}

/**
 * Errol's user id, or null when nothing has been machine-filed yet. Read-only:
 * unlike the ingestion path it never creates the user, so a page that only
 * wants to leave Errol's tickets out does not write to the database.
 */
export async function findErrolId(
  db: Pick<PrismaClient, "user">,
): Promise<string | null> {
  const errol = await db.user.findUnique({
    where: { email: errolIdentity().email },
    select: { id: true },
  });
  return errol?.id ?? null;
}
