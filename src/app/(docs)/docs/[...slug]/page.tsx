import type { Metadata } from "next";
import {
  DocsArticlePage,
  docsPageMetadata,
  docsStaticParams,
} from "~/app/_components/docs/DocsArticlePage";

// Every page is built at deploy time and served from the CDN. "error" fails
// the build if anything here starts reading the request (a cookie, a header,
// the session). An unknown slug renders `notFound()`, like the blog;
// `dynamicParams = false` was tried, but Next 15.5 then reports each 404 as
// a NoFallbackError through `onRequestError`, which goes to Sentry.
export const dynamic = "error";

interface DocsPageProps {
  params: Promise<{ slug: string[] }>;
}

export const generateStaticParams = docsStaticParams;

export async function generateMetadata({ params }: DocsPageProps): Promise<Metadata> {
  const { slug } = await params;
  return docsPageMetadata(slug);
}

export default async function DocsPage({ params }: DocsPageProps) {
  const { slug } = await params;
  return <DocsArticlePage slug={slug} />;
}
