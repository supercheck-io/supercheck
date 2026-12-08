import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowRight, Box, Cloud, ListChecks, Scale, ServerCog, Target, TriangleAlert } from "lucide-react";
import { SiteHeader } from "../../../components/site-header";
import { SiteFooter } from "../../../components/site-footer";
import { JsonLd } from "../../../components/json-ld";
import { CheckList, primaryButton, secondaryButton, textLink } from "../../../components/landing/ui";
import { alternatives, getAlternative } from "../../../lib/alternatives";
import { AREA_SOFT, ComparisonCards, FaqAccordion, SupercheckTile, VendorTile } from "../../../components/marketing-cards";
import { breadcrumbJsonLd, faqJsonLd, pageMetadata } from "../../../lib/page-metadata";
import { DEMO_URL, SIGN_UP_URL } from "../../../lib/site-nav";

export const dynamicParams = false;

export function generateStaticParams() {
  return alternatives.map((a) => ({ slug: a.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const a = getAlternative((await params).slug);
  if (!a) return {};
  return pageMetadata({
    title: `${a.metaTitle} | Supercheck`,
    description: a.metaDescription,
    path: `/alternatives/${a.slug}`,
  });
}

export default async function AlternativesPage({ params }: { params: Promise<{ slug: string }> }) {
  const a = getAlternative((await params).slug);
  if (!a) notFound();

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <JsonLd data={faqJsonLd(a.faq)} />
      <JsonLd
        data={breadcrumbJsonLd([
          { name: "Alternatives", path: "/alternatives" },
          { name: a.metaTitle, path: `/alternatives/${a.slug}` },
        ])}
      />
      <SiteHeader />

      <main>
        <section className="mx-auto grid max-w-6xl items-start gap-12 px-4 pt-16 pb-14 sm:px-6 md:pt-24 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
          <div>
            <Link href="/alternatives" className="text-sm font-medium text-fd-primary hover:underline">
              Alternatives
            </Link>
            <h1 className="mt-3 max-w-4xl text-balance text-4xl font-semibold tracking-tight sm:text-5xl md:leading-[1.08]">{a.title}</h1>
            <p className="mt-6 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">{a.intro}</p>
            {a.guide && (
              <Link href={a.guide.href} className={`${textLink} mt-4`}>
                {a.guide.label}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            )}
          </div>
          <div aria-labelledby="criteria-heading" role="region" className="rounded-2xl border border-monitor/25 bg-monitor/5 p-6">
            <h2 id="criteria-heading" className="flex items-center gap-2.5 font-semibold">
              <span aria-hidden="true" className={`inline-flex size-8 items-center justify-center rounded-lg ${AREA_SOFT.monitor}`}>
                <ListChecks className="size-4" />
              </span>
              What to look for
            </h2>
            <CheckList items={a.criteria} area="monitor" className="mt-5" />
          </div>
        </section>

        <section aria-labelledby="options-heading" className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="options-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              The options
            </h2>
            <ol className="mt-10 grid gap-5 lg:grid-cols-2">
              {a.options.map((option) => {
                const ours = option.name === "Supercheck";
                return (
                  <li
                    key={option.name}
                    className={`flex flex-col rounded-xl border p-6 ${ours ? "border-automate/30 bg-automate/5" : "border-fd-border bg-fd-background"}`}
                  >
                    <div className="flex items-start gap-3">
                      {ours ? <SupercheckTile /> : <VendorTile name={option.name} />}
                      <div className="min-w-0">
                        <h3 className="text-lg font-semibold tracking-tight">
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
                        {option.source && (
                          <p className="mt-0.5 text-xs text-fd-muted-foreground">
                            <a
                              href={option.source}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="underline hover:text-fd-foreground"
                            >
                              Source
                            </a>
                            , read in {a.asOf}
                          </p>
                        )}
                      </div>
                    </div>
                    <p className="mt-4 text-sm leading-relaxed text-fd-muted-foreground">{option.summary}</p>
                    <dl className="mt-5 grid flex-1 gap-x-6 gap-y-4 border-t border-fd-border pt-5 text-sm sm:grid-cols-2">
                      {(
                        [
                          [Cloud, "Hosted option", option.hosted],
                          [Scale, "License", option.license],
                          [Box, "Checks", option.checks],
                          [Target, "Best for", option.bestFor],
                          [TriangleAlert, "Keep in mind", option.limits],
                          [ServerCog, "Self-hosting", option.selfHost],
                        ] as const
                      ).map(([Icon, term, value]) => (
                        <div key={term}>
                          <dt className="flex items-center gap-1.5 font-medium">
                            <Icon className="size-3.5 text-fd-muted-foreground" aria-hidden="true" />
                            {term}
                          </dt>
                          <dd className="mt-1 leading-relaxed text-fd-muted-foreground">{value}</dd>
                        </div>
                      ))}
                    </dl>
                  </li>
                );
              })}
            </ol>
            <p className="mt-4 text-xs leading-relaxed text-fd-muted-foreground">
              Third-party details come from each project&rsquo;s own site, documentation or repository, read in {a.asOf}.
            </p>
          </div>
        </section>

        <section aria-labelledby="faq-heading" className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="faq-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              Frequently asked questions
            </h2>
            <FaqAccordion items={a.faq} className="mt-10" />
          </div>
        </section>

        <section className="border-t border-fd-border">
          <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-8 px-4 py-16 sm:px-6 md:flex-row md:items-center md:py-20">
            <div className="max-w-xl">
              <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">Try Supercheck Cloud</h2>
              <p className="mt-3 text-fd-muted-foreground">
                Start a free trial with no card required, or open the live demo: a populated project with monitors, tests, incidents and a status page.
              </p>
            </div>
            <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
              <a href={SIGN_UP_URL} className={primaryButton}>
                Start free
                <ArrowRight className="size-4" aria-hidden="true" />
              </a>
              <a href={DEMO_URL} target="_blank" rel="noopener noreferrer" className={secondaryButton}>
                Open the live demo
              </a>
            </div>
          </div>
        </section>
        <nav aria-labelledby="more-heading" className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
            <h2 id="more-heading" className="text-2xl font-semibold tracking-tight">
              More comparisons
            </h2>
            <ComparisonCards exclude={`/alternatives/${a.slug}`} className="mt-6" />
          </div>
        </nav>
      </main>

      <SiteFooter />
    </div>
  );
}
