import type { Heading } from "~/lib/docs/types";

export interface BlogMeta {
  title: string;
  /** Shorter <title> for search results, when `title` is too long (~60 chars with the suffix). */
  seoTitle?: string;
  description?: string;
  date: string;
  author?: string;
  tags?: string[];
  coverImage?: string;
}

export interface BlogPost {
  meta: BlogMeta;
  content: string;
  headings: Heading[];
  slug: string;
}
