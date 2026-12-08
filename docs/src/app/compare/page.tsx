import { SiteHeader } from "../../components/site-header";
import { SiteFooter } from "../../components/site-footer";
import { ComparisonCards } from "../../components/marketing-cards";
import { breadcrumbJsonLd, pageMetadata } from "../../lib/page-metadata";
import { JsonLd } from "../../components/json-ld";

const title = "Compare Supercheck with Checkly, Datadog and more | Supercheck";
const description =
  "How open-source Supercheck compares with Checkly, Datadog, Better Stack, Grafana Cloud k6, OneUptime, Uptime Kuma and UptimeRobot, plus alternatives pages for each.";

export const metadata = pageMetadata({ title, description, path: "/compare" });

export default function CompareHub() {
  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <JsonLd data={breadcrumbJsonLd([{ name: "Home", path: "/" }, { name: "Compare", path: "/compare" }])} />
      <SiteHeader />
      <main className="mx-auto max-w-6xl px-4 pt-16 pb-24 sm:px-6 md:pt-24">
        <h1 className="max-w-3xl text-balance text-4xl font-semibold tracking-tight sm:text-5xl">Compare Supercheck</h1>
        <p className="mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">
          Side-by-side comparisons with the tools teams use for synthetic monitoring and uptime. Every vendor figure links its
          source and the month it was read.
        </p>
        <ComparisonCards className="mt-12" />
      </main>
      <SiteFooter />
    </div>
  );
}
