import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { SiteHeader } from "../../components/site-header";
import { SiteFooter } from "../../components/site-footer";
import { comparisons } from "../../lib/compare";
import { alternatives } from "../../lib/alternatives";
import { pageMetadata } from "../../lib/page-metadata";

const title = "Compare Supercheck with Checkly, Datadog and more | Supercheck";
const description =
  "How open-source Supercheck compares with Checkly, Datadog Synthetics and Better Stack, and the alternatives to Checkly and Uptime Kuma.";

export const metadata = pageMetadata({ title, description, path: "/compare" });

const card =
  "group flex h-full flex-col rounded-xl border border-fd-border bg-fd-background p-6 transition-colors hover:border-fd-foreground/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary";

function CardLink({ href, title, body }: { href: string; title: string; body: string }) {
  return (
    <Link href={href} className={card}>
      <span className="font-semibold">{title}</span>
      <span className="mt-1.5 flex-1 text-sm leading-relaxed text-fd-muted-foreground">{body}</span>
      <span className="mt-5 inline-flex items-center gap-1 text-sm font-medium text-fd-primary">
        Read the comparison
        <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden="true" />
      </span>
    </Link>
  );
}

export default function CompareHub() {
  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <SiteHeader />
      <main className="mx-auto max-w-6xl px-4 pt-16 pb-24 sm:px-6 md:pt-24">
        <h1 className="max-w-3xl text-balance text-4xl font-semibold tracking-tight sm:text-5xl">Compare Supercheck</h1>
        <p className="mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">
          Side-by-side comparisons with the tools teams use for synthetic monitoring and uptime, with sources and dates for
          every vendor figure.
        </p>

        <section aria-labelledby="vs-heading" className="mt-14">
          <h2 id="vs-heading" className="text-xl font-semibold tracking-tight">Supercheck compared with other tools</h2>
          <ul className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {comparisons.map((c) => (
              <li key={c.slug}>
                <CardLink href={`/compare/${c.slug}`} title={`Supercheck vs ${c.name}`} body={c.metaDescription} />
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="alt-heading" className="mt-14">
          <h2 id="alt-heading" className="text-xl font-semibold tracking-tight">Alternatives</h2>
          <ul className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {alternatives.map((a) => (
              <li key={a.slug}>
                <CardLink href={`/alternatives/${a.slug}`} title={`${a.name} alternatives`} body={a.metaDescription} />
              </li>
            ))}
          </ul>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
