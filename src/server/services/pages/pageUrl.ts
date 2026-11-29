import type { Prisma, PrismaClient } from "@prisma/client";
import { getPublicBaseUrlFromEnv } from "~/lib/urls";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * A Page's full web link, `<base>/w/<workspaceSlug>/pages/<id>` (D-0104), so
 * an agent can hand a person a link that opens. The base comes from
 * `getPublicBaseUrlFromEnv` (www.exponential.im on Vercel, the install's own
 * URL elsewhere), never from `NEXT_PUBLIC_APP_URL` alone: it is unset in
 * every Vercel environment.
 */
export function pageWebUrl(workspaceSlug: string, pageId: string): string {
  return `${getPublicBaseUrlFromEnv()}/w/${workspaceSlug}/pages/${pageId}`;
}

/** Add `url` to a page object in a known workspace. */
export async function withPageUrl<T extends { id: string }>(
  db: Db,
  workspaceId: string,
  page: T,
): Promise<T & { url: string | null }> {
  const workspace = await db.workspace.findUnique({
    where: { id: workspaceId },
    select: { slug: true },
  });
  return { ...page, url: workspace ? pageWebUrl(workspace.slug, page.id) : null };
}
