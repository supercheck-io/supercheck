import { SiteHeader } from "../../components/site-header";
import { SiteFooter } from "../../components/site-footer";
import { PostCard } from "../../components/marketing-cards";
import { getBlogPosts, postSummary } from "../../lib/source";
import { pageMetadata } from "../../lib/page-metadata";

const title = "Blog | Supercheck";
const description =
  "Guides to Playwright synthetic monitoring, k6 load testing, uptime monitoring, status pages and incident response with open-source Supercheck.";

export const metadata = pageMetadata({ title, description, path: "/blog" });

export default function BlogIndex() {
  const [featured, ...rest] = getBlogPosts().map(postSummary);
  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <SiteHeader />
      <main className="mx-auto max-w-6xl px-4 pt-16 pb-24 sm:px-6 md:pt-24">
        <h1 className="text-balance text-4xl font-semibold tracking-tight sm:text-5xl">Blog</h1>
        <p className="mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">
          Step-by-step guides to testing, monitoring and incident response in Supercheck.
        </p>
        {featured && (
          <ul className="mt-12 grid gap-5 md:grid-cols-2">
            <li className="md:col-span-2">
              <PostCard post={featured} featured />
            </li>
            {rest.map((post) => (
              <li key={post.url}>
                <PostCard post={post} />
              </li>
            ))}
          </ul>
        )}
      </main>
      <SiteFooter />
    </div>
  );
}
