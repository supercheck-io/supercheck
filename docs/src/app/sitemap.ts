import type { MetadataRoute } from "next";
import { getBlogPosts, source } from "../lib/source";
import { comparisons } from "../lib/compare";
import { alternatives } from "../lib/alternatives";
import { products } from "../lib/products";
import { solutions } from "../lib/solutions";
import { tools } from "../lib/tools";
import { gitLastModified } from "../lib/git-date";

export const dynamic = "force-static";

const SITE = "https://supercheck.io";
// These docs paths only redirect to the welcome page.
const REDIRECT_ONLY = new Set(["/docs", "/docs/app", "/docs/app/quickstart"]);

export default function sitemap(): MetadataRoute.Sitemap {
  const posts = getBlogPosts();
  const newestPost = posts.reduce<Date | undefined>((d, p) => (!d || p.data.date > d ? p.data.date : d), undefined);
  // Each page with the source files its content comes from (route folder plus the data it renders).
  const pages: [string, Date | undefined][] = [
    ["", gitLastModified("src/app/(home)", "src/components/landing")],
    ["/pricing", gitLastModified("src/app/pricing", "src/lib/pricing-data.ts", "src/components/pricing", "../app/src/lib/billing")],
    ...products.map((p): [string, Date | undefined] => [`/product/${p.slug}`, gitLastModified("src/app/product", "src/lib/products.ts")]),
    ...solutions.map((s): [string, Date | undefined] => [`/solutions/${s.slug}`, gitLastModified("src/app/solutions", "src/lib/solutions.ts")]),
    ["/tools", gitLastModified("src/app/tools/page.tsx", "src/lib/tools.ts")],
    ...tools.map((t): [string, Date | undefined] => [`/tools/${t.slug}`, gitLastModified("src/app/tools/[tool]", "src/lib/tools.ts", "src/components/tools")]),
    ["/tools/bot", gitLastModified("src/app/tools/bot")],
    ["/blog", newestPost],
    ["/compare", gitLastModified("src/app/compare/page.tsx", "src/lib/compare.ts")],
    ["/alternatives", gitLastModified("src/app/alternatives/page.tsx", "src/lib/alternatives.ts")],
    ...comparisons.map((c): [string, Date | undefined] => [`/compare/${c.slug}`, gitLastModified("src/app/compare/[vendor]", "src/lib/compare.ts")]),
    ...alternatives.map((a): [string, Date | undefined] => [`/alternatives/${a.slug}`, gitLastModified("src/app/alternatives/[slug]", "src/lib/alternatives.ts")]),
    ["/changelog", gitLastModified("src/app/changelog", "../CHANGELOG.md")],
    ["/security", gitLastModified("src/app/security")],
    ["/support", gitLastModified("src/app/support")],
    ["/privacy", gitLastModified("src/app/privacy")],
    ["/terms", gitLastModified("src/app/terms")],
    ...source.getPages().filter((page) => !REDIRECT_ONLY.has(page.url)).map((page): [string, Date | undefined] => [page.url, page.data.lastModified ? new Date(page.data.lastModified) : undefined]),
  ];
  return [
    ...pages.map(([path, lastModified]) => ({ url: `${SITE}${path}`, lastModified })),
    ...posts.map((post) => ({ url: `${SITE}${post.url}`, lastModified: post.data.date })),
  ];
}
