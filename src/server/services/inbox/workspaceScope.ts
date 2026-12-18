import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * The inbox's workspace filter. Every tab spans all of the user's workspaces;
 * with a workspace picked, each tab narrows to the rows of that workspace.
 * These helpers only narrow rows the tab has already scoped to the caller, so
 * an id the caller cannot see returns nothing rather than leaking anything.
 */

export interface InboxWorkspace {
  id: string;
  slug: string;
  name: string;
}

/**
 * An action's workspace is its own, or its project's when it has none — the
 * same fallback the inbox rows use to name it (`a.workspace ?? a.project?.workspace`).
 */
export function actionInWorkspaceWhere(workspaceId: string): Prisma.ActionWhereInput {
  return {
    OR: [{ workspaceId }, { workspaceId: null, project: { workspaceId } }],
  };
}

/** `{ AND: [where, scope] }`, or `where` itself when no workspace is picked. */
export function scopeTo<T extends object>(where: T, scope: T | null): T {
  return scope ? ({ AND: [where, scope] } as T) : where;
}

const WORKSPACE_HREF = /^\/w\/([^/?#]+)/;

/** The workspace slug of an in-app href (`/w/<slug>/…`), or null. */
export function workspaceSlugFromHref(href: string | null | undefined): string | null {
  if (!href) return null;
  return WORKSPACE_HREF.exec(href)?.[1] ?? null;
}

/** The `workspaceId` a notification's emitter stored in its metadata, if any. */
export function workspaceIdFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = (metadata as Record<string, unknown>).workspaceId;
  return typeof value === "string" && value ? value : null;
}

/**
 * Deeplinks into the workspace: the root itself (`/w/<slug>`, with or without
 * a query or hash) and everything under it. The same links
 * `workspaceSlugFromHref` reads a slug from, so a row the list names
 * "Acme · …" is also a row the Acme filter keeps.
 */
function workspaceDeeplinkWhere(slug: string): Prisma.NotificationWhereInput[] {
  const root = `/w/${slug}`;
  return [
    { deeplink: root },
    ...["/", "?", "#"].map((next) => ({ deeplink: { startsWith: `${root}${next}` } })),
  ];
}

/**
 * Notifications have no workspace column. Most emitters store `workspaceId`
 * in the metadata, and most deeplinks start with `/w/<slug>/`: a notification
 * is in the workspace when either says so.
 */
export async function notificationInWorkspaceWhere(
  db: PrismaClient,
  workspaceId: string,
): Promise<Prisma.NotificationWhereInput> {
  const workspace = await db.workspace.findUnique({
    where: { id: workspaceId },
    select: { slug: true },
  });
  return {
    OR: [
      { metadata: { path: ["workspaceId"], equals: workspaceId } },
      ...(workspace ? workspaceDeeplinkWhere(workspace.slug) : []),
    ],
  };
}

/**
 * The workspace each notification belongs to, by the same two signals as the
 * filter, in one query for the whole page. Null when neither names one (a
 * notification about the user's account, say).
 */
export async function resolveNotificationWorkspaces(
  db: PrismaClient,
  rows: Array<{ deeplink: string | null; metadata: unknown }>,
): Promise<Array<InboxWorkspace | null>> {
  const refs = rows.map((row) => ({
    id: workspaceIdFromMetadata(row.metadata),
    slug: workspaceSlugFromHref(row.deeplink),
  }));
  const ids = [...new Set(refs.flatMap((ref) => (ref.id ? [ref.id] : [])))];
  const slugs = [...new Set(refs.flatMap((ref) => (ref.slug ? [ref.slug] : [])))];
  if (ids.length === 0 && slugs.length === 0) return refs.map(() => null);

  const workspaces = await db.workspace.findMany({
    where: { OR: [{ id: { in: ids } }, { slug: { in: slugs } }] },
    select: { id: true, slug: true, name: true },
  });
  const byId = new Map(workspaces.map((w) => [w.id, w]));
  const bySlug = new Map(workspaces.map((w) => [w.slug, w]));
  return refs.map(
    (ref) =>
      (ref.id ? byId.get(ref.id) : undefined) ??
      (ref.slug ? bySlug.get(ref.slug) : undefined) ??
      null,
  );
}
