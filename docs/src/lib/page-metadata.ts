import type { Metadata } from "next";
import { OG_IMAGE } from "./assets";

export const SITE_URL = "https://supercheck.io";

/** Title, description, canonical and social tags for a marketing page, in the shape the product pages use. */
export function pageMetadata({
  title,
  description,
  path,
  type = "website",
  publishedTime,
}: {
  title: string;
  description: string;
  path: string;
  type?: "website" | "article";
  publishedTime?: string;
}): Metadata {
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: path },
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
