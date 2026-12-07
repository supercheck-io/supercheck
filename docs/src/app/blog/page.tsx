import Link from "next/link";
import { SiteHeader } from "../../components/site-header";
import { SiteFooter } from "../../components/site-footer";
import { getBlogPosts } from "../../lib/source";
import { pageMetadata } from "../../lib/page-metadata";
import { formatDate } from "../../lib/format";

const title = "Blog | Supercheck";
const description =
  "Guides to Playwright synthetic monitoring, k6 load testing, uptime monitoring, status pages and incident response with open-source Supercheck.";

export const metadata = pageMetadata({ title, description, path: "/blog" });

export default function BlogIndex() {
  const posts = getBlogPosts();
  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <SiteHeader />
      <main className="mx-auto max-w-3xl px-4 pt-16 pb-24 sm:px-6 md:pt-24">
        <h1 className="text-balance text-4xl font-semibold tracking-tight sm:text-5xl">Blog</h1>
        <p className="mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">
          Practical guides to testing, monitoring and incident response, with working examples.
        </p>
        <ol className="mt-12 divide-y divide-fd-border border-y border-fd-border">
          {posts.map((post) => (
            <li key={post.url}>
              <article className="py-8">
                <p className="text-sm text-fd-muted-foreground">
                  <time dateTime={post.data.date.toISOString()}>{formatDate(post.data.date)}</time>
                  {post.data.tags.length > 0 && <span> in {post.data.tags.join(", ")}</span>}
                </p>
                <h2 className="mt-2 text-xl font-semibold tracking-tight">
                  <Link
                    href={post.url}
                    className="rounded-sm hover:text-fd-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary"
                  >
                    {post.data.title}
                  </Link>
                </h2>
                <p className="mt-2 text-pretty leading-relaxed text-fd-muted-foreground">{post.data.description}</p>
              </article>
            </li>
          ))}
        </ol>
      </main>
      <SiteFooter />
    </div>
  );
}
