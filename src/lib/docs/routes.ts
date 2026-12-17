/**
 * Where the docs live, for the middleware.
 *
 * `/docs` is public and static: the CDN serves one HTML page to every
 * visitor, built for a signed-out reader. Signed-in readers should keep the
 * app shell around the docs (the "?" help link opens them from inside the
 * app), and that shell is per user. So the middleware rewrites their `/docs`
 * requests to the in-app copy at `/app-docs`, which the browser never shows.
 *
 * No Node imports here: the middleware runs on the edge.
 */

export const DOCS_PATH = "/docs";
export const IN_APP_DOCS_PATH = "/app-docs";

function suffixAfter(base: string, pathname: string): string | null {
  if (pathname === base) return "";
  if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  return null;
}

/**
 * The in-app path a signed-in reader's docs request is rewritten to, or null
 * if the path is not a docs page. Matches on a segment boundary, so a sibling
 * like `/docs-internal` is left alone.
 */
export function inAppDocsPath(pathname: string): string | null {
  const suffix = suffixAfter(DOCS_PATH, pathname);
  return suffix === null ? null : `${IN_APP_DOCS_PATH}${suffix}`;
}

/**
 * The public docs path for a direct request to the in-app copy, or null.
 * Rewrites do not run the middleware again, so any request that arrives at
 * `/app-docs` was typed or linked; it is sent to the one public URL.
 */
export function publicDocsPath(pathname: string): string | null {
  const suffix = suffixAfter(IN_APP_DOCS_PATH, pathname);
  return suffix === null ? null : `${DOCS_PATH}${suffix}`;
}
