import type { Metadata } from "next";
import { DocsArticlePage, docsPageMetadata } from "~/app/_components/docs/DocsArticlePage";

interface InAppDocsPageProps {
  params: Promise<{ slug: string[] }>;
}

export async function generateMetadata({ params }: InAppDocsPageProps): Promise<Metadata> {
  const { slug } = await params;
  return docsPageMetadata(slug);
}

export default async function InAppDocsPage({ params }: InAppDocsPageProps) {
  const { slug } = await params;
  return <DocsArticlePage slug={slug} />;
}
