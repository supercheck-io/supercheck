import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { SiteHeader } from "../../../components/site-header";
import { SiteFooter } from "../../../components/site-footer";
import { JsonLd } from "../../../components/json-ld";
import { CheckList, primaryButton, secondaryButton, textLink } from "../../../components/landing/ui";
import { comparisons, comparisonRows, getComparison } from "../../../lib/compare";
import { alternatives } from "../../../lib/alternatives";
import { COMPETITORS, SUPERCHECK_PLANS } from "../../../lib/pricing-data";
import { breadcrumbJsonLd, faqJsonLd, pageMetadata } from "../../../lib/page-metadata";
import { DEMO_URL } from "../../../lib/site-nav";

export const dynamicParams = false;

export function generateStaticParams() {
  return comparisons.map((c) => ({ vendor: c.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ vendor: string }> }) {
  const c = getComparison((await params).vendor);
  if (!c) return {};
  return pageMetadata({ title: `${c.metaTitle} | Supercheck`, description: c.metaDescription, path: `/compare/${c.slug}` });
}

const cell = "px-4 py-3 align-top";

export default async function ComparePage({ params }: { params: Promise<{ vendor: string }> }) {
  const c = getComparison((await params).vendor);
  if (!c) notFound();
  const vendor = COMPETITORS.find((v) => v.id === c.vendorKey)!;
  const rows = comparisonRows(c);
  const others = comparisons.filter((o) => o.slug !== c.slug);

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <JsonLd data={faqJsonLd(c.faq)} />
      <JsonLd data={breadcrumbJsonLd([{ name: "Compare", path: "/compare" }, { name: c.metaTitle, path: `/compare/${c.slug}` }])} />
      <SiteHeader />

      <main>
        <section className="mx-auto max-w-6xl px-4 pt-16 pb-14 sm:px-6 md:pt-24">
          <Link href="/compare" className="text-sm font-medium text-fd-primary hover:underline">
            Compare
          </Link>
          <h1 className="mt-3 max-w-4xl text-balance text-4xl font-semibold tracking-tight sm:text-5xl md:leading-[1.08]">
            {c.title}
          </h1>
          <p className="mt-6 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">{c.intro}</p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <a href={DEMO_URL} target="_blank" rel="noopener noreferrer" className={primaryButton}>
              Try the live demo
              <ArrowRight className="size-4" aria-hidden="true" />
            </a>
            <Link href="/pricing" className={secondaryButton}>
              See Supercheck pricing
            </Link>
          </div>
        </section>

        <section aria-labelledby="glance-heading" className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="glance-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              Side by side
            </h2>
            <dl className="mt-8 divide-y divide-fd-border rounded-xl border border-fd-border bg-fd-background text-sm sm:hidden">
              {rows.map((row) => (
                <div key={row.name} className="p-4">
                  <dt className="font-medium">{row.name}</dt>
                  <dd className="mt-2 grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
                    <span className="text-fd-muted-foreground">Supercheck</span>
                    <span>{row.supercheck}</span>
                    <span className="text-fd-muted-foreground">{c.name}</span>
                    <span className="text-fd-muted-foreground">{row.vendor}</span>
                  </dd>
                </div>
              ))}
            </dl>
            <div className="mt-8 hidden overflow-x-auto rounded-xl border border-fd-border bg-fd-background sm:block">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Supercheck and {c.name} compared</caption>
                <thead className="border-b border-fd-border bg-fd-muted/50">
                  <tr>
                    <th scope="col" className={`${cell} w-1/4 font-medium text-fd-muted-foreground`}>
                      Feature
                    </th>
                    <th scope="col" className={`${cell} font-semibold`}>Supercheck</th>
                    <th scope="col" className={`${cell} font-semibold`}>{c.name}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-fd-border">
                  {rows.map((row) => (
                    <tr key={row.name}>
                      <th scope="row" className={`${cell} font-medium`}>{row.name}</th>
                      <td className={cell}>{row.supercheck}</td>
                      <td className={`${cell} text-fd-muted-foreground`}>{row.vendor}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-4 text-xs leading-relaxed text-fd-muted-foreground">
              {c.name} details come from its public{" "}
              <a href={c.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline hover:text-fd-foreground">
                pricing and product pages
              </a>
              , read in {vendor.asOf}. &ldquo;Not listed&rdquo; means the page names no such product, not that it cannot be
              assembled from other tools. Prices change; check the vendor&rsquo;s page before you decide.
            </p>
          </div>
        </section>

        <section aria-labelledby="pricing-heading" className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="pricing-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              How each one charges
            </h2>
            <div className="mt-10 grid gap-10 md:grid-cols-2 md:gap-8">
              <div className="border-t border-fd-border pt-6">
                <h3 className="font-semibold">Supercheck</h3>
                <p className="mt-2 text-sm leading-relaxed text-fd-muted-foreground">
                  Self-hosting is free under AGPL-3.0. Supercheck Cloud is coming soon, and its waitlist is open:{" "}
                  {SUPERCHECK_PLANS.map(
                    (plan) =>
                      `${plan.name} is $${plan.monthlyFee} a month with ${plan.includedPlaywrightMinutes.toLocaleString("en-US")} Playwright minutes, then $${plan.overagePerMinute} a minute`,
                  ).join("; ")}
                  . Plans also include k6, status pages and AI SRE investigations.
                </p>
                <Link href="/pricing" className={`${textLink} mt-4`}>
                  Pricing details
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              </div>
              <div className="border-t border-fd-border pt-6">
                <h3 className="font-semibold">{c.name}</h3>
                <p className="mt-2 text-sm leading-relaxed text-fd-muted-foreground">
                  {vendor.billing} {vendor.note}
                </p>
                <a href={c.sourceUrl} target="_blank" rel="noopener noreferrer" className={`${textLink} mt-4`}>
                  {c.name} pricing
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </a>
              </div>
            </div>
          </div>
        </section>

        <section aria-labelledby="fit-heading" className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="fit-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              Which one fits
            </h2>
            <div className="mt-10 grid gap-10 md:grid-cols-2 md:gap-8">
              <div className="border-t border-fd-border pt-6">
                <h3 className="font-semibold">Choose Supercheck if</h3>
                <CheckList items={c.chooseSupercheck} className="mt-4" />
              </div>
              <div className="border-t border-fd-border pt-6">
                <h3 className="font-semibold">Choose {c.name} if</h3>
                <CheckList items={c.chooseVendor} className="mt-4" />
              </div>
            </div>
          </div>
        </section>

        <section aria-labelledby="faq-heading" className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="faq-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              Frequently asked questions
            </h2>
            <dl className="mt-10 grid gap-x-8 gap-y-8 md:grid-cols-2">
              {c.faq.map((item) => (
                <div key={item.question} className="border-t border-fd-border pt-6">
                  <dt className="font-semibold">{item.question}</dt>
                  <dd className="mt-2 text-sm leading-relaxed text-fd-muted-foreground">{item.answer}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <nav aria-labelledby="more-heading" className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
            <h2 id="more-heading" className="text-xl font-semibold tracking-tight">More comparisons</h2>
            <ul className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:gap-6">
              {others.map((o) => (
                <li key={o.slug}>
                  <Link href={`/compare/${o.slug}`} className={textLink}>
                    Supercheck vs {o.name}
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                </li>
              ))}
              {alternatives.map((a) => (
                <li key={a.slug}>
                  <Link href={`/alternatives/${a.slug}`} className={textLink}>
                    {a.name} alternatives
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </nav>
      </main>

      <SiteFooter />
    </div>
  );
}
