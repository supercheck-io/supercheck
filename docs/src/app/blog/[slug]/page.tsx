import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { SiteHeader } from "../../../components/site-header";
import { SiteFooter } from "../../../components/site-footer";
import { UpdatesSignup } from "../../../components/updates-signup";
import { JsonLd } from "../../../components/json-ld";
import { primaryButton, secondaryButton } from "../../../components/landing/buttons";
import { blog, getBlogPosts, postSummary } from "../../../lib/source";
import { AREA_SOFT, PostIcon, PostRow, TagChip } from "../../../components/marketing-cards";
import { getMDXComponents } from "../../../mdx-components";
import { SITE_URL, breadcrumbJsonLd, pageMetadata } from "../../../lib/page-metadata";
import { formatDate } from "../../../lib/format";
import { DEMO_URL, SIGN_UP_URL } from "../../../lib/site-nav";

export const dynamicParams = false;

export function generateStaticParams() {
  return blog.getPages().map((post) => ({ slug: post.slugs[0] }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const post = blog.getPage([(await params).slug]);
  if (!post) return {};
  return pageMetadata({
    title: `${post.data.title} | Supercheck`,
    description: post.data.description ?? "",
    path: post.url,
    type: "article",
    publishedTime: post.data.date.toISOString(),
    blogFeed: true,
  });
}

export default async function BlogPost({ params }: { params: Promise<{ slug: string }> }) {
  const post = blog.getPage([(await params).slug]);
  if (!post) notFound();
  const MDX = post.data.body;
  const toc = post.data.toc.filter((item) => item.depth === 2);
  const summary = postSummary(post);
  const more = getBlogPosts()
    .filter((p) => p.url !== post.url)
    .slice(0, 2)
    .map(postSummary);

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <JsonLd
        data={{
          "@context": "https://schema.org",
          "@type": "BlogPosting",
          headline: post.data.title,
          description: post.data.description,
          datePublished: post.data.date.toISOString(),
          image: [`${SITE_URL}/og.png`],
          author: {
            "@type": "Organization",
            name: post.data.author,
            url: SITE_URL,
          },
          publisher: {
            "@type": "Organization",
            name: "Supercheck",
            url: SITE_URL,
            logo: `${SITE_URL}/supercheck-logo.png`,
          },
          mainEntityOfPage: `${SITE_URL}${post.url}`,
          keywords: post.data.tags.join(", "),
        }}
      />
      <JsonLd
        data={breadcrumbJsonLd([
          { name: "Blog", path: "/blog" },
          { name: post.data.title, path: post.url },
        ])}
      />
      <SiteHeader />
      <main className="mx-auto max-w-6xl px-4 pt-12 pb-24 sm:px-6 md:pt-16">
        <Link
          href="/blog"
          className="inline-flex items-center gap-1.5 rounded-sm text-sm text-fd-muted-foreground hover:text-fd-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          Blog
        </Link>
        <header className="mt-6 max-w-3xl">
          <div className="flex flex-wrap items-center gap-2">
            <span aria-hidden="true" className={`inline-flex size-8 items-center justify-center rounded-lg ${AREA_SOFT[summary.area]}`}>
              <PostIcon name={summary.icon} area={summary.area} className="size-4" />
            </span>
            {summary.tags.map((tag) => (
              <TagChip key={tag} area={summary.area}>
                {tag}
              </TagChip>
            ))}
          </div>
          <h1 className="mt-5 text-balance text-3xl font-semibold tracking-tight sm:text-4xl md:leading-[1.12]">{post.data.title}</h1>
          <p className="mt-4 text-pretty text-lg leading-relaxed text-fd-muted-foreground">{post.data.description}</p>
          <p className="mt-4 text-sm text-fd-muted-foreground">
            <time dateTime={post.data.date.toISOString()}>{formatDate(post.data.date)}</time>, {summary.minutes} min read, by{" "}
            {post.data.author}
          </p>
        </header>

        <div className="mt-12 grid gap-12 border-t border-fd-border pt-10 lg:grid-cols-[minmax(0,1fr)_14rem]">
          <article className="prose min-w-0 max-w-3xl">
            <MDX components={getMDXComponents()} />
          </article>
          {toc.length > 0 && (
            <nav aria-labelledby="toc-heading" className="hidden lg:block">
              <div className="sticky top-24">
                <h2 id="toc-heading" className="text-sm font-semibold">
                  On this page
                </h2>
                <ul className="mt-3 space-y-2 border-l border-fd-border text-sm">
                  {toc.map((item) => (
                    <li key={item.url}>
                      <a
                        href={item.url}
                        className="-ml-px block border-l border-transparent pl-3 text-fd-muted-foreground hover:border-fd-foreground hover:text-fd-foreground"
                      >
                        {item.title}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            </nav>
          )}
        </div>

        <section aria-labelledby="cta-heading" className="mt-20 max-w-3xl rounded-xl border border-monitor/25 bg-monitor/5 p-6 sm:p-8">
          <h2 id="cta-heading" className="text-xl font-semibold tracking-tight">
            Try it in Supercheck
          </h2>
          <p className="mt-2 text-fd-muted-foreground">
            Start a 30-day free trial on Supercheck Cloud, no card required, or explore a populated project in the live demo.
          </p>
          <div className="mt-6 flex flex-col gap-3 sm:flex-row">
            <a href={SIGN_UP_URL} className={primaryButton}>
              Start free
              <ArrowRight className="size-4" aria-hidden="true" />
            </a>
            <a href={DEMO_URL} target="_blank" rel="noopener noreferrer" className={secondaryButton}>
              Open the live demo
            </a>
          </div>
        </section>

        <UpdatesSignup className="mt-8 max-w-3xl" />

        {more.length > 0 && (
          <section aria-labelledby="more-heading" className="mt-20">
            <h2 id="more-heading" className="text-xl font-semibold tracking-tight">
              Keep reading
            </h2>
            <ol className="mt-5 divide-y divide-fd-border border-y border-fd-border">
              {more.map((p) => (
                <li key={p.url}>
                  <PostRow post={p} headingLevel={3} />
                </li>
              ))}
            </ol>
          </section>
        )}
      </main>
      <SiteFooter />
    </div>
  );
}
