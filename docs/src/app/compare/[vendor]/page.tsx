import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { SiteHeader } from "../../../components/site-header";
import { SiteFooter } from "../../../components/site-footer";
import { JsonLd } from "../../../components/json-ld";
import { CheckList, primaryButton, secondaryButton, textLink } from "../../../components/landing/ui";
import { comparisons, comparisonRows, getComparison, rowStyle } from "../../../lib/compare";
import { AREA_SOFT, ComparisonCards, FaqAccordion, SupercheckTile, VendorTile } from "../../../components/marketing-cards";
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
  return pageMetadata({
    title: `${c.metaTitle} | Supercheck`,
    description: c.metaDescription,
    path: `/compare/${c.slug}`,
  });
}

const cell = "px-4 py-3 align-top";

export default async function ComparePage({ params }: { params: Promise<{ vendor: string }> }) {
  const c = getComparison((await params).vendor);
  if (!c) notFound();
  const vendor = COMPETITORS.find((v) => v.id === c.vendorKey)!;
  const rows = comparisonRows(c);

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <JsonLd data={faqJsonLd(c.faq)} />
      <JsonLd
        data={breadcrumbJsonLd([
          { name: "Compare", path: "/compare" },
          { name: c.metaTitle, path: `/compare/${c.slug}` },
        ])}
      />
      <SiteHeader />

      <main>
        <section className="mx-auto grid max-w-6xl items-center gap-12 px-4 pt-16 pb-14 sm:px-6 md:pt-24 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
          <div>
            <Link href="/compare" className="text-sm font-medium text-fd-primary hover:underline">
              Compare
            </Link>
            <h1 className="mt-3 max-w-4xl text-balance text-4xl font-semibold tracking-tight sm:text-5xl md:leading-[1.08]">{c.title}</h1>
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
          </div>
          <div className="rounded-2xl border border-fd-border bg-fd-card p-5 shadow-[0_24px_48px_-24px_rgb(0_0_0/0.25)] sm:p-6">
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <SupercheckTile className="size-10 max-sm:hidden" />
                <span className="text-sm leading-tight font-semibold sm:text-base">Supercheck</span>
              </div>
              <span className="text-xs font-medium text-fd-muted-foreground">vs</span>
              <div className="flex min-w-0 items-center justify-end gap-2.5">
                <span className="text-right text-sm leading-tight font-semibold sm:text-base">{c.name}</span>
                <VendorTile name={c.name} className="size-10 text-base max-sm:hidden" />
              </div>
            </div>
            <dl className="mt-5 divide-y divide-fd-border border-t border-fd-border">
              {c.glance.map((g) => (
                <div key={g.label} className="py-3.5">
                  <dt className="text-center text-xs font-medium text-fd-muted-foreground">{g.label}</dt>
                  <dd className="mt-1.5 grid grid-cols-2 gap-3 text-sm">
                    <span className="font-semibold text-automate">
                      <span className="sr-only">Supercheck: </span>
                      {g.supercheck}
                    </span>
                    <span className="text-right text-fd-muted-foreground">
                      <span className="sr-only">{c.name}: </span>
                      {g.vendor}
                    </span>
                  </dd>
                </div>
              ))}
            </dl>
            <p className="mt-2 text-xs leading-relaxed text-fd-muted-foreground">
              {c.name} figures from its{" "}
              <a href={c.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline hover:text-fd-foreground">
                pricing and product pages
              </a>
              , read in {vendor.asOf}. &ldquo;Not listed&rdquo; means the page names no such product.
            </p>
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
                  <dt className="flex items-center gap-2.5 font-medium">
                    <RowIcon name={row.name} />
                    {row.name}
                  </dt>
                  <dd className="mt-3 grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
                    <span className="font-medium text-automate">Supercheck</span>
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
                    <th scope="col" className={`${cell} bg-automate/5 font-semibold`}>
                      <span className="inline-flex items-center gap-2">
                        <SupercheckTile className="size-6" />
                        Supercheck
                      </span>
                    </th>
                    <th scope="col" className={`${cell} font-semibold`}>
                      <span className="inline-flex items-center gap-2">
                        <VendorTile name={c.name} className="size-6 text-xs" />
                        {c.name}
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-fd-border">
                  {rows.map((row) => (
                    <tr key={row.name}>
                      <th scope="row" className={`${cell} font-medium`}>
                        <span className="flex items-center gap-2.5">
                          <RowIcon name={row.name} />
                          {row.name}
                        </span>
                      </th>
                      <td className={`${cell} bg-automate/5`}>{row.supercheck}</td>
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
              , read in {vendor.asOf}. &ldquo;Not listed&rdquo; means the page names no such product, not that it cannot be assembled from
              other tools. Prices change; check the vendor&rsquo;s page before you decide.
            </p>
          </div>
        </section>

        <section aria-labelledby="pricing-heading" className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="pricing-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              How each one charges
            </h2>
            <div className="mt-10 grid gap-5 md:grid-cols-2">
              <div className="flex flex-col rounded-xl border border-automate/30 bg-automate/5 p-6">
                <h3 className="flex items-center gap-2.5 font-semibold">
                  <SupercheckTile className="size-8" />
                  Supercheck
                </h3>
                <p className="mt-4 flex-1 text-sm leading-relaxed text-fd-muted-foreground">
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
              <div className="flex flex-col rounded-xl border border-fd-border bg-fd-background p-6">
                <h3 className="flex items-center gap-2.5 font-semibold">
                  <VendorTile name={c.name} className="size-8 text-sm" />
                  {c.name}
                </h3>
                <p className="mt-4 flex-1 text-sm leading-relaxed text-fd-muted-foreground">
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
            <div className="mt-10 grid gap-5 md:grid-cols-2">
              <div className="rounded-xl border border-automate/30 bg-fd-background p-6">
                <h3 className="flex items-center gap-2.5 font-semibold">
                  <SupercheckTile className="size-8" />
                  Choose Supercheck if
                </h3>
                <CheckList items={c.chooseSupercheck} area="automate" className="mt-5" />
              </div>
              <div className="rounded-xl border border-fd-border bg-fd-background p-6">
                <h3 className="flex items-center gap-2.5 font-semibold">
                  <VendorTile name={c.name} className="size-8 text-sm" />
                  Choose {c.name} if
                </h3>
                <CheckList items={c.chooseVendor} className="mt-5" />
              </div>
            </div>
          </div>
        </section>

        <section aria-labelledby="faq-heading" className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-20">
            <h2 id="faq-heading" className="text-2xl font-semibold tracking-tight sm:text-3xl">
              Frequently asked questions
            </h2>
            <FaqAccordion items={c.faq} className="mt-10" />
          </div>
        </section>

        <nav aria-labelledby="more-heading" className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
            <h2 id="more-heading" className="text-2xl font-semibold tracking-tight">
              More comparisons
            </h2>
            <ComparisonCards exclude={`/compare/${c.slug}`} className="mt-6" />
          </div>
        </nav>
      </main>

      <SiteFooter />
    </div>
  );
}

function RowIcon({ name }: { name: string }) {
  const { icon: Icon, area, chip } = rowStyle(name);
  return (
    <span aria-hidden="true" className={`inline-flex size-7 shrink-0 items-center justify-center rounded-md ${chip ?? AREA_SOFT[area]}`}>
      <Icon className="size-3.5" />
    </span>
  );
}
