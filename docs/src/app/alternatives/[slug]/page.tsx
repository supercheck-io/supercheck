import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { SiteHeader } from "../../../components/site-header";
import { SiteFooter } from "../../../components/site-footer";
import { JsonLd } from "../../../components/json-ld";
import { CheckList, primaryButton, secondaryButton, textLink } from "../../../components/landing/ui";
import { alternatives, getAlternative } from "../../../lib/alternatives";
import { comparisons } from "../../../lib/compare";
import { breadcrumbJsonLd, faqJsonLd, pageMetadata } from "../../../lib/page-metadata";
import { DEMO_URL } from "../../../lib/site-nav";

export const dynamicParams = false;

export function generateStaticParams() {
  return alternatives.map((a) => ({ slug: a.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const a = getAlternative((await params).slug);
  if (!a) return {};
  return pageMetadata({ title: `${a.metaTitle} | Supercheck`, description: a.metaDescription, path: `/alternatives/${a.slug}` });
}

export default async function AlternativesPage({ params }: { params: Promise<{ slug: string }> }) {
  const a = getAlternative((await params).slug);
  if (!a) notFound();

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <JsonLd data={faqJsonLd(a.faq)} />
      <JsonLd data={breadcrumbJsonLd([{ name: "Compare", path: "/compare" }, { name: a.metaTitle, path: `/alternatives/${a.slug}` }])} />
      <SiteHeader />

      <main>
        <section className="mx-auto max-w-6xl px-4 pt-16 pb-14 sm:px-6 md:pt-24">
          <Link href="/compare" className="text-sm font-medium text-fd-primary hover:underline">
            Compare
          </Link>
          <h1 className="mt-3 max-w-4xl text-balance text-4xl font-semibold tracking-tight sm:text-5xl md:leading-[1.08]">
            {a.title}
          </h1>
          <p className="mt-6 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">{a.intro}</p>
        </section>

        <section aria-labelledby="criteria-heading" className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="criteria-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              What to look for
            </h2>
            <CheckList items={a.criteria} className="mt-8 max-w-2xl text-base" />
          </div>
        </section>

        <section aria-labelledby="options-heading" className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="options-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              The options
            </h2>
            <ol className="mt-10 divide-y divide-fd-border border-y border-fd-border">
              {a.options.map((option) => (
                <li key={option.name} className="grid gap-6 py-8 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)] lg:gap-10">
                  <div>
                    <h3 className="text-xl font-semibold tracking-tight">
                      {option.href.startsWith("/") ? (
                        <Link href={option.href} className="hover:text-fd-primary">
                          {option.name}
                        </Link>
                      ) : (
                        <a href={option.href} target="_blank" rel="noopener noreferrer" className="hover:text-fd-primary">
                          {option.name}
                        </a>
                      )}
                    </h3>
                    <p className="mt-2 text-sm leading-relaxed text-fd-muted-foreground">{option.summary}</p>
                  </div>
                  <dl className="grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
                    {[
                      ["License", option.license],
                      ["Self-hosting", option.selfHost],
                      ["Hosted option", option.hosted],
                      ["Checks", option.checks],
                      ["Best for", option.bestFor],
                      ["Keep in mind", option.limits],
                    ].map(([term, value]) => (
                      <div key={term}>
                        <dt className="font-medium">{term}</dt>
                        <dd className="mt-1 leading-relaxed text-fd-muted-foreground">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </li>
              ))}
            </ol>
            <p className="mt-4 text-xs leading-relaxed text-fd-muted-foreground">
              Third-party details come from each project&rsquo;s own site, documentation or repository, read in {a.asOf}.
              Sources:{" "}
              {a.options
                .filter((o) => o.source)
                .map((o, i, list) => (
                  <span key={o.name}>
                    <a href={o.source} target="_blank" rel="noopener noreferrer" className="underline hover:text-fd-foreground">
                      {o.name}
                    </a>
                    {i < list.length - 1 ? ", " : "."}
                  </span>
                ))}
            </p>
          </div>
        </section>

        <section aria-labelledby="faq-heading" className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="faq-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              Frequently asked questions
            </h2>
            <dl className="mt-10 grid gap-x-8 gap-y-8 md:grid-cols-2">
              {a.faq.map((item) => (
                <div key={item.question} className="border-t border-fd-border pt-6">
                  <dt className="font-semibold">{item.question}</dt>
                  <dd className="mt-2 text-sm leading-relaxed text-fd-muted-foreground">{item.answer}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section className="border-t border-fd-border">
          <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-8 px-4 py-16 sm:px-6 md:flex-row md:items-center md:py-20">
            <div className="max-w-xl">
              <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">See Supercheck with real data</h2>
              <p className="mt-3 text-fd-muted-foreground">
                The live demo is a populated project with monitors, tests, incidents and a status page.
              </p>
              {comparisons.length > 0 && (
                <ul className="mt-5 flex flex-wrap gap-x-6 gap-y-2">
                  {comparisons.map((c) => (
                    <li key={c.slug}>
                      <Link href={`/compare/${c.slug}`} className={textLink}>
                        Supercheck vs {c.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
              <a href={DEMO_URL} target="_blank" rel="noopener noreferrer" className={primaryButton}>
                Open the live demo
                <ArrowRight className="size-4" aria-hidden="true" />
              </a>
              <Link href="/docs/app/deployment/self-hosted" className={secondaryButton}>
                Self-host Supercheck
              </Link>
            </div>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
