import type { Metadata } from "next";
import { OG_IMAGE } from "./assets";

export const SITE_URL = "https://supercheck.io";
export const BLOG_FEED_PATH = "/blog/rss.xml";

// Search results cut titles at about 60 characters and descriptions at about 160.
const MAX_TITLE = 60;
const MAX_DESCRIPTION = 160;

/** Appends the first suffix that keeps the title within search-result length, or none. */
export function fitTitle(title: string, suffixes: string[]): string {
  for (const suffix of suffixes) if (title.length + suffix.length + 3 <= MAX_TITLE) return `${title} | ${suffix}`;
  return title;
}

/** Cuts text at a word boundary so it fits a meta description. */
export function fitDescription(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_DESCRIPTION) return clean;
  // lastIndexOf returns -1 when the text has no space to cut at, so fall back to a hard cut.
  const cut = clean.lastIndexOf(" ", MAX_DESCRIPTION - 1);
  return `${clean.slice(0, cut > 0 ? cut : MAX_DESCRIPTION - 1)}…`;
}

/** Title, description, canonical and social tags for a marketing page, in the shape the product pages use. */
export function pageMetadata({
  title,
  description,
  path,
  type = "website",
  publishedTime,
  blogFeed = false,
}: {
  title: string;
  description: string;
  path: string;
  type?: "website" | "article";
  publishedTime?: string;
  /** Advertise the blog RSS feed in the page head. */
  blogFeed?: boolean;
}): Metadata {
  // Pages pass "Name | Supercheck"; drop the suffix when it would push the title past search-result length.
  if (title.length > MAX_TITLE) title = title.replace(/ \| Supercheck$/, "");
  return {
    title: { absolute: title },
    description,
    alternates: {
      canonical: path,
      ...(blogFeed && { types: { "application/rss+xml": [{ url: BLOG_FEED_PATH, title: "Supercheck blog" }] } }),
    },
    openGraph: { title, description, url: path, siteName: "Supercheck", type, images: [OG_IMAGE], ...(publishedTime && { publishedTime }) },
    twitter: { card: "summary_large_image", title, description, images: [OG_IMAGE] },
  };
}

/** BreadcrumbList for a page below a section hub, e.g. Blog > Post. */
export function breadcrumbJsonLd(items: { name: string; path: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: `${SITE_URL}${item.path}`,
    })),
  };
}

/** FAQPage for a list of questions shown on the page. */
export function faqJsonLd(faq: { question: string; answer: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faq.map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: { "@type": "Answer", text: item.answer },
    })),
  };
}
