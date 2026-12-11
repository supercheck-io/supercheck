import { SiteHeader } from "../../components/site-header";
import { SiteFooter } from "../../components/site-footer";
import { PostRow } from "../../components/marketing-cards";
import { getBlogPosts, postSummary } from "../../lib/source";
import { breadcrumbJsonLd, pageMetadata } from "../../lib/page-metadata";
import { JsonLd } from "../../components/json-ld";

const title = "Blog | Supercheck";
const description =
  "Guides to Playwright synthetic monitoring, k6 load testing, uptime monitoring, status pages and incident response with open-source Supercheck.";

export const metadata = pageMetadata({ title, description, path: "/blog", blogFeed: true });

export default function BlogIndex() {
  const posts = getBlogPosts().map(postSummary);
  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <JsonLd data={breadcrumbJsonLd([{ name: "Home", path: "/" }, { name: "Blog", path: "/blog" }])} />
      <SiteHeader />
      <main className="mx-auto max-w-3xl px-4 pt-16 pb-24 sm:px-6 md:pt-24">
        <h1 className="text-balance text-4xl font-semibold tracking-tight sm:text-5xl">Blog</h1>
        <p className="mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">
          Step-by-step guides to testing, monitoring and incident response in Supercheck.
        </p>
        <ol className="mt-12 divide-y divide-fd-border border-y border-fd-border">
          {posts.map((post) => (
            <li key={post.url}>
              <PostRow post={post} />
            </li>
          ))}
        </ol>
      </main>
      <SiteFooter />
    </div>
  );
}
