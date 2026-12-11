import type { Metadata } from "next";
import { DocsArticlePage, docsPageMetadata } from "~/app/_components/docs/DocsArticlePage";

export function generateMetadata(): Promise<Metadata> {
  return docsPageMetadata([]);
}

export default function InAppDocsIndexPage() {
  return <DocsArticlePage slug={[]} />;
}
