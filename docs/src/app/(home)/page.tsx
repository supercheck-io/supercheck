import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { ArrowRight, Code, Globe, Radio } from "lucide-react";
import { SiteHeader } from "../../components/site-header";
import { CodeWindow } from "../../components/landing/code-window";
import { IncidentExample } from "../../components/landing/incident-example";
import { CopyCommand, HeroVideo } from "../../components/landing/interactive";
import { CheckList, IconChip, Screenshot, SectionHeading, SolutionCards, primaryButton, secondaryButton, textLink, type Area } from "../../components/landing/ui";
import { SiteFooter } from "../../components/site-footer";
import { toolGroups } from "../../components/landing/tool-logos";
import { ToolsBand } from "../../components/tools/tools-band";
import { GITHUB_URL, LINKEDIN_URL, SIGN_UP_URL, YOUTUBE_URL } from "../../lib/site-nav";
import { OG_IMAGE, versioned } from "../../lib/assets";

const TITLE = "Supercheck: open-source testing, monitoring and AI SRE";
const DESCRIPTION =
  "Playwright and k6 testing, uptime and synthetic monitoring, AI incident investigation and status pages on Supercheck Cloud. Open source. Start free.";

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: "/" },
  openGraph: { title: TITLE, description: DESCRIPTION, url: "/", siteName: "Supercheck", type: "website", images: [OG_IMAGE] },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION, images: [OG_IMAGE] },
};

// Organization and software facts for search results. The trial is free, so the offer price is 0.
const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": "https://supercheck.io/#organization",
      name: "Supercheck",
      url: "https://supercheck.io",
      logo: "https://supercheck.io/supercheck-logo.png",
      sameAs: [GITHUB_URL, YOUTUBE_URL, LINKEDIN_URL],
    },
    {
      "@type": "WebSite",
      "@id": "https://supercheck.io/#website",
      name: "Supercheck",
      url: "https://supercheck.io",
      publisher: { "@id": "https://supercheck.io/#organization" },
    },
    {
      "@type": "SoftwareApplication",
      name: "Supercheck",
      url: "https://supercheck.io",
      description: DESCRIPTION,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Linux",
      license: "https://www.gnu.org/licenses/agpl-3.0.html",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD", availability: "https://schema.org/InStock", description: "30-day free trial of Supercheck Cloud, no card required." },
      publisher: { "@id": "https://supercheck.io/#organization" },
    },
  ],
};

// AI SRE has its own section above; these are the parts that find a failure and tell people about it.
const products = [
  {
    title: "Monitor",
    area: "monitor" as Area,
    icon: Globe,
    summary: "Know when something breaks before your users tell you.",
    href: "/docs/app/monitor",
    shot: { src: "/screenshots/site/monitors-list.webp", alt: "Monitors list with HTTP, website, port, heartbeat, MCP, AI endpoint and synthetic monitors" },
    items: [
      "HTTP, website, ping and port checks",
      "MCP server, AI endpoint and heartbeat monitors",
      "Uptime checks as often as every minute on paid plans",
      "Synthetic monitors that replay Playwright journeys",
      "Thresholds that cut noisy alerts",
    ],
  },
  {
    title: "Automate",
    area: "automate" as Area,
    icon: Code,
    summary: "Write, record and run end-to-end and load tests.",
    href: "/docs/app/automate",
    shot: { src: "/screenshots/site/playground-editor.webp", alt: "Playground editor with a Playwright checkout test" },
    items: [
      "Playwright browser, API and database tests",
      "k6 load tests with live logs and run comparison",
      "Jobs on a schedule or from CI",
      "Recorder extension for Chrome and Edge",
      "Requirements with coverage tracking",
    ],
  },
  {
    title: "Communicate",
    area: "communicate" as Area,
    icon: Radio,
    summary: "Tell your team first, then tell your users.",
    href: "/docs/app/communicate",
    shot: { src: "/screenshots/site/status-page-public.webp", alt: "Public status page with a degraded performance banner, an active incident and 90 days of uptime per component" },
    items: [
      "Notifications by email, Slack, Teams, Discord, Telegram, webhooks and paging presets",
      "Public status pages on your own domain",
      "Email, Slack, webhook, RSS and calendar subscribers",
    ],
  },
];

const proof = [
  { title: "Read the code", body: "The core is open source under AGPLv3.", href: GITHUB_URL },
  { title: "Changelog", body: "Every release, with its date and what changed.", href: "/changelog" },
  { title: "Security", body: "How runs are isolated, and how to report a problem.", href: "/security" },
];

const configExample = `import { defineConfig } from '@supercheck/cli'

export default defineConfig({
  schemaVersion: '1.0',
  project: { organization: '<org-id>', project: '<project-id>' },
  tests: {
    playwright: { testMatch: '_supercheck_/playwright/**/*.pw.ts' },
    k6: { testMatch: '_supercheck_/k6/**/*.k6.ts' },
  },
  monitors: [
    {
      name: 'API health',
      type: 'http_request',
      target: 'https://api.example.com/health',
      frequencyMinutes: 5,
    },
  ],
  jobs: [
    {
      name: 'Nightly E2E suite',
      tests: ['_supercheck_/playwright/checkout.pw.ts'],
      jobType: 'playwright',
      cronSchedule: '0 2 * * *',
    },
  ],
})`;

const runOptions = [
  {
    title: "Isolated by default",
    body: "Tests run in Kubernetes workloads sandboxed with gVisor. Private networks, mail ports and cluster control ports are blocked.",
    link: { href: "/security", label: "How runs are isolated" },
  },
  {
    title: "No server to run",
    body: "Supercheck Cloud runs and updates the platform. Start with a 30-day free trial, no card required.",
    link: { href: "/pricing", label: "See Cloud plans" },
  },
  {
    title: "Open source",
    body: "The core is open source under AGPLv3, so your team can read the code behind every check.",
    link: { href: "https://github.com/supercheck-io/supercheck", label: "View the source on GitHub" },
  },
];

export default async function HomePage() {
  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }}
      />
      <SiteHeader />

      <main>
        {/* Hero */}
        <section className="mx-auto max-w-6xl px-4 pt-16 pb-12 sm:px-6 md:pt-20">
          {/* Wide screens: headline left, text and buttons right, level at the bottom. Narrower: stacked. */}
          <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-end lg:gap-14">
            <h1 className="text-balance text-4xl font-semibold tracking-tight sm:text-5xl md:text-6xl md:leading-[1.05] lg:text-5xl lg:leading-[1.05] xl:text-6xl xl:leading-[1.05]">
              Open-source testing, monitoring, and AI SRE{" "}
              <span className="whitespace-nowrap">
                – <span className="hero-accent">as code</span>
              </span>
            </h1>
            <div>
              <p className="max-w-xl text-pretty text-lg leading-relaxed text-fd-muted-foreground">
                Run Playwright and k6 tests, monitor uptime, investigate incidents with AI, and keep customers updated
                on status pages.
              </p>
              <div className="mt-6 flex gap-3">
                <a href={SIGN_UP_URL} className={`${primaryButton} flex-auto sm:flex-none`}>
                  Start free
                  <ArrowRight className="size-4" aria-hidden="true" />
                </a>
                <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className={`${secondaryButton} flex-auto sm:flex-none`}>
                  View on GitHub
                </a>
              </div>
              <p className="mt-3 text-sm text-fd-muted-foreground">30-day free trial, no card required.</p>
            </div>
          </div>

          <div className="mt-12 md:mt-14">
            <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-fd-border bg-fd-card shadow-[0_1px_2px_rgb(0_0_0/0.04),0_24px_48px_-24px_rgb(0_0_0/0.25)]">
              <HeroVideo>
                <Image
                  src={versioned("/supercheck-screenshot.webp")}
                  alt="Supercheck dashboard with monitors, test runs and incidents"
                  fill
                  sizes="(min-width: 1152px) 1152px, 100vw"
                  className="object-cover object-top"
                  priority
                  fetchPriority="high"
                />
              </HeroVideo>
            </div>
          </div>
        </section>

        {/* Proof: only things a visitor can open and check */}
        <section aria-labelledby="proof-heading" className="border-t border-fd-border">
          <div className="mx-auto grid max-w-6xl gap-6 px-4 py-10 sm:px-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
            <h2 id="proof-heading" className="text-lg font-semibold tracking-tight">Check it yourself</h2>
            <ul className="grid gap-5 sm:grid-cols-3 sm:gap-8">
              {proof.map((item) => (
                <li key={item.href}>
                  <Link href={item.href} className={textLink}>
                    {item.title}
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                  <p className="mt-0.5 text-sm text-fd-muted-foreground">{item.body}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* AI SRE */}
        <section className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto grid max-w-6xl items-start gap-10 px-4 py-20 sm:px-6 md:py-24 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-14">
            <div>
              <SectionHeading eyebrow="AI SRE" title="From alert to likely cause, with the evidence">
                A failing monitor or job with incident creation on opens an incident. Run an investigation, and AI SRE
                reads the results and the logs and metrics you connect, then links findings to the evidence. It is
                read-only: you decide the fix.
              </SectionHeading>
              <CheckList
                area="ai"
                className="mt-6"
                items={[
                  "One incident per failing source, resolved on recovery unless acknowledged",
                  "Rates its confidence and says when the evidence is not enough",
                  "Read-only connectors: GitHub, Kubernetes, Prometheus, Grafana, Sentry, Datadog and more",
                  "Private Agent for systems inside your network",
                  "Copilot chat for follow-up questions on paid plans",
                ]}
              />
              <Link href="/product/ai-sre" className={`${textLink} mt-6`}>
                See how AI SRE works
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            </div>
            <IncidentExample />
          </div>
        </section>

        {/* Product */}
        <section className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 md:py-24">
            <SectionHeading eyebrow="Platform" title="One place for the work between deploy and incident">
              Tests, uptime, incidents and status pages, sharing one set of projects, alerts and history.
            </SectionHeading>
            <div className="mt-12 grid gap-14 lg:grid-cols-3 lg:gap-8">
              {products.map((product) => (
                <div key={product.title}>
                  <Screenshot src={product.shot.src} alt={product.shot.alt} sizes="(min-width: 1024px) 352px, 100vw" />
                  <div className="mt-6 flex items-center gap-3">
                    <IconChip icon={product.icon} area={product.area} />
                    <h3 className="text-xl font-semibold tracking-tight">{product.title}</h3>
                  </div>
                  <p className="mt-3 text-fd-muted-foreground">{product.summary}</p>
                  <CheckList items={product.items} area={product.area} className="mt-5" />
                  <Link href={product.href} className={`${textLink} mt-5`}>
                    {product.title} docs
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                </div>
              ))}
            </div>
          </div>
        </section>

        <ToolsBand />

        {/* Works with */}
        <section aria-labelledby="works-with-heading" className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
            <h2 id="works-with-heading" className="text-sm text-fd-muted-foreground">
              Works with the tools you already use
            </h2>
            <div className="mt-6 grid gap-x-10 gap-y-6 sm:grid-cols-2 lg:grid-cols-[auto_auto_1fr_auto]">
              {toolGroups.map((group) => (
                <div key={group.title}>
                  <h3 className="text-xs font-medium text-fd-muted-foreground">{group.title}</h3>
                  <ul className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-3">
                    {group.tools.map((tool) => (
                      <li key={tool.name} className="flex items-center gap-2 text-sm font-medium text-fd-foreground/80">
                        {tool.mark}
                        {tool.name}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* As code */}
        <section className="border-t border-fd-border">
          <div className="mx-auto grid max-w-6xl items-start gap-12 px-4 py-20 sm:px-6 md:py-24 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <div>
              <SectionHeading eyebrow="As code" title="Keep tests and monitors in your repository">
                Define tests, monitors and jobs in one TypeScript file. Review in pull requests, deploy from
                your terminal or CI.
              </SectionHeading>
              <div className="mt-6">
                <CopyCommand />
                <p className="mt-2 text-sm text-fd-muted-foreground">
                  then <code className="font-mono text-[13px] text-fd-foreground">supercheck init</code>
                </p>
              </div>
              <div className="mt-8 overflow-hidden rounded-lg border border-fd-border">
                <table className="w-full text-sm">
                  <thead className="bg-fd-muted/40 text-left text-xs text-fd-muted-foreground">
                    <tr>
                      <th scope="col" className="px-4 py-2 font-medium">Command</th>
                      <th scope="col" className="px-4 py-2 font-medium">What it does</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      ["supercheck pull", "Export what already exists in a project"],
                      ["supercheck diff", "Preview what a deploy would change"],
                      ["supercheck deploy", "Apply the configuration"],
                    ].map(([cmd, desc]) => (
                      <tr key={cmd} className="border-t border-fd-border">
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[13px]">{cmd}</td>
                        <td className="px-4 py-2.5 text-fd-muted-foreground">{desc}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="mt-8 rounded-lg border border-fd-border p-4">
                <p className="text-sm font-medium">Ask your AI tools about it</p>
                <p className="mt-1 text-sm text-fd-muted-foreground">
                  An MCP server, read-only by default, lets Claude, Cursor and VS Code read tests, runs, monitors and
                  incidents.
                </p>
              </div>
              <div className="mt-6 flex flex-wrap gap-x-6 gap-y-2">
                <Link href="/docs/cli" className={textLink}>
                  CLI documentation
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
                <Link href="/docs/mcp" className={textLink}>
                  MCP server
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              </div>
            </div>
            <CodeWindow code={configExample} filename="supercheck.config.ts" />
          </div>
        </section>

        {/* Solutions */}
        <section className="border-t border-fd-border bg-fd-card/40">
          <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 md:py-24">
            <SectionHeading eyebrow="Solutions" title="Built for the people who keep software working">
              How developers, SRE, QA and engineering leaders use Supercheck.
            </SectionHeading>
            <SolutionCards className="mt-12" />
          </div>
        </section>

        {/* Where it runs */}
        <section className="border-t border-fd-border">
          <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 md:py-24">
            <SectionHeading eyebrow="Supercheck Cloud" title="Hosted for you, open source underneath" />
            <div className="mt-12 grid gap-px overflow-hidden rounded-xl border border-fd-border bg-fd-border md:grid-cols-3">
              {runOptions.map((option) => (
                <div key={option.title} className="flex flex-col bg-fd-background p-6 sm:p-8">
                  <h3 className="font-semibold">{option.title}</h3>
                  <p className="mt-2 flex-1 text-sm leading-relaxed text-fd-muted-foreground">{option.body}</p>
                  <Link href={option.link.href} className={`${textLink} mt-6`}>
                    {option.link.label}
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Closing */}
        <section className="border-t border-fd-border">
          <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-8 px-4 py-16 sm:px-6 md:flex-row md:items-center md:py-20">
            <div className="max-w-xl">
              <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">Start monitoring in minutes</h2>
              <p className="mt-3 text-fd-muted-foreground">
                30-day free trial on Supercheck Cloud, no card required.
              </p>
            </div>
            <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
              <a href={SIGN_UP_URL} className={primaryButton}>
                Start free
                <ArrowRight className="size-4" aria-hidden="true" />
              </a>
            </div>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
