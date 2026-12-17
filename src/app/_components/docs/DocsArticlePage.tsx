import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { getDocContent, getAllDocSlugs, getDocLastUpdated } from "~/lib/docs/getDoc";
import { docsEditUrl } from "~/lib/docs/content";
import { MarkdownRenderer } from "~/app/_components/shared/MarkdownRenderer";
import { PRODUCT_NAME } from "~/lib/brand";
import { getPublicBaseUrlFromEnv } from "~/lib/urls";
import { docsOgImageUrl } from "~/lib/docs/ogImage";
import { DocsContent } from "./DocsContent";
import { DocsTableOfContents } from "./DocsTableOfContents";

/**
 * One docs page, by slug (`[]` is the docs index). Shared by the public,
 * static docs route and the in-app copy signed-in readers are rewritten to,
 * so both serve the same page and the same metadata. The canonical URL is
 * always the public `/docs/...` one.
 */

export async function docsStaticParams(): Promise<{ slug: string[] }[]> {
  const slugs = await getAllDocSlugs();
  return slugs.map((slug) => ({ slug }));
}

export async function docsPageMetadata(slug: string[]): Promise<Metadata> {
  const isIndex = slug.length === 0;
  const doc = await getDocContent(slug);

  if (!doc) {
    return {
      title: isIndex ? `Documentation | ${PRODUCT_NAME}` : `Page Not Found — ${PRODUCT_NAME} Docs`,
    };
  }

  const path = isIndex ? "/docs" : `/docs/${slug.join("/")}`;
  const title = `${doc.meta.title} — ${PRODUCT_NAME} Docs`;
  const description =
    doc.meta.description ??
    (isIndex
      ? `${PRODUCT_NAME} documentation — learn how to use the platform.`
      : `Learn about ${doc.meta.title} in the ${PRODUCT_NAME} documentation.`);
  const url = `${getPublicBaseUrlFromEnv()}${path}`;

  return {
    title,
    description,
    alternates: {
      canonical: url,
    },
    openGraph: {
      type: "website",
      title,
      description,
      url,
      siteName: PRODUCT_NAME,
      images: [{ url: docsOgImageUrl(path), width: 1200, height: 630 }],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [docsOgImageUrl(path)],
    },
  };
}

export async function DocsArticlePage({ slug }: { slug: string[] }) {
  const doc = await getDocContent(slug);

  if (!doc) {
    notFound();
  }

  return (
    <>
      <DocsContent
        doc={doc}
        lastUpdated={getDocLastUpdated(doc.filePath)}
        editUrl={docsEditUrl(doc.filePath)}
      >
        <MarkdownRenderer content={doc.content} format="markdown" />
      </DocsContent>
      <DocsTableOfContents headings={doc.headings} />
    </>
  );
}
