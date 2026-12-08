import { SiteHeader } from "../../components/site-header";
import { SiteFooter } from "../../components/site-footer";
import { ComparisonCards } from "../../components/marketing-cards";
import { breadcrumbJsonLd, pageMetadata } from "../../lib/page-metadata";
import { JsonLd } from "../../components/json-ld";

const title = "Alternatives to Checkly, Better Stack and more | Supercheck";
const description =
  "Alternatives to Checkly, Better Stack, Datadog Synthetics, UptimeRobot, Uptime Kuma, Pingdom and Atlassian Statuspage, with licenses, hosting and pricing models, including open source.";

export const metadata = pageMetadata({ title, description, path: "/alternatives" });

export default function AlternativesHub() {
  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <JsonLd data={breadcrumbJsonLd([{ name: "Home", path: "/" }, { name: "Alternatives", path: "/alternatives" }])} />
      <SiteHeader />
      <main className="mx-auto max-w-6xl px-4 pt-16 pb-24 sm:px-6 md:pt-24">
        <h1 className="max-w-3xl text-balance text-4xl font-semibold tracking-tight sm:text-5xl">Alternatives</h1>
        <p className="mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">
          Options for teams leaving a monitoring or synthetic testing tool, with Supercheck as one entry. Every vendor figure links
          its source and the month it was read.
        </p>
        <ComparisonCards only="/alternatives/" className="mt-12" />
      </main>
      <SiteFooter />
    </div>
  );
}
