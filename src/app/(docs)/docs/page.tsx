import type { Metadata } from "next";
import { DocsArticlePage, docsPageMetadata } from "~/app/_components/docs/DocsArticlePage";

// Built once and served from the CDN. "error" fails the build if anything
// here starts reading the request (a cookie, a header, the session).
export const dynamic = "error";

export function generateMetadata(): Promise<Metadata> {
  return docsPageMetadata([]);
}

export default function DocsIndexPage() {
  return <DocsArticlePage slug={[]} />;
}
