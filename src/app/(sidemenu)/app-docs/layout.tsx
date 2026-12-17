import type { ReactNode } from "react";
import { auth } from "~/server/auth";
import { DocsShell } from "~/app/_components/docs/DocsShell";

/**
 * The docs inside the app shell. Signed-in readers of `/docs/...` are
 * rewritten here by the middleware (see `~/lib/docs/routes`); the browser
 * keeps showing `/docs/...`. The shell's `Layout` only draws the app chrome
 * for a session, so this checks the same session rather than assuming one.
 */
export default async function InAppDocsLayout({ children }: { children: ReactNode }) {
  const session = await auth();
  return <DocsShell inApp={!!session?.user}>{children}</DocsShell>;
}
