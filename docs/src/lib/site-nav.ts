import type { ComponentType } from "react";
import { K6Mark, PlaywrightMark } from "../components/landing/tool-logos";
import {
  ArrowLeftRight,
  BellRing,
  Blocks,
  BookOpen,
  Braces,
  Cable,
  Chrome,
  ClipboardCheck,
  Code,
  Globe,
  History,
  Newspaper,
  Layers,
  Scale,
  MousePointerClick,
  Siren,
  Sparkles,
  Tally4,
  Target,
  Terminal,
  Users,
  Wrench,
} from "lucide-react";

export const GITHUB_URL = "https://github.com/supercheck-io/supercheck";
export const YOUTUBE_URL = "https://www.youtube.com/@supercheckhq";
export const LINKEDIN_URL = "https://www.linkedin.com/company/supercheckhq";
export const X_URL = "https://x.com/supercheckhq";
export const BLUESKY_URL = "https://bsky.app/profile/supercheck.io";
export const SIGN_IN_URL = "https://app.supercheck.io/sign-in";
// Cloud accounts are created through GitHub or Google on the sign-in page; intent=start words it as a trial.
export const SIGN_UP_URL = `${SIGN_IN_URL}?intent=start`;
export const DEMO_URL = process.env.NEXT_PUBLIC_DEMO_URL || "https://demo.supercheck.dev";
// Hosted signup form for the product-updates email list (any provider with double opt-in).
// Unset means the signup links and box are hidden.
const updatesFormUrl = (process.env.NEXT_PUBLIC_UPDATES_FORM_URL ?? "").trim();
export const UPDATES_FORM_URL = updatesFormUrl.startsWith("https://") ? updatesFormUrl : "";

export interface NavItem {
  title: string;
  description: string;
  href: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;
}

export interface NavGroup {
  title: string;
  items: NavItem[];
}

export interface NavMenu {
  label: string;
  groups: NavGroup[];
}

// Product groups follow the docs sections (Automate, Monitor, Respond, Communicate); the app sidebar puts Automate and Monitor together under Check.
export const productMenu: NavMenu = {
  label: "Product",
  groups: [
    {
      title: "Automate",
      items: [
        { title: "Browser tests", description: "Playwright end-to-end tests", href: "/docs/app/automate/browser-test", icon: Chrome },
        { title: "API and database tests", description: "Endpoints, payloads and queries", href: "/docs/app/automate/api-test", icon: ArrowLeftRight },
        { title: "Load testing", description: "k6 with live logs and comparison", href: "/docs/app/automate/performance-test", icon: K6Mark },
        { title: "Recorder", description: "Record flows in Chrome or Edge", href: "/docs/recorder", icon: MousePointerClick },
        { title: "Requirements", description: "Coverage for each requirement", href: "/docs/app/automate/requirements", icon: Target },
      ],
    },
    {
      title: "Monitor",
      items: [
        { title: "Uptime monitoring", description: "HTTP, website, SSL, ping and port", href: "/product/uptime-monitoring", icon: Globe },
        { title: "Synthetic monitoring", description: "Playwright tests on a schedule", href: "/product/synthetic-monitoring", icon: PlaywrightMark },
      ],
    },
    {
      title: "Respond",
      items: [
        { title: "Incidents", description: "Opened by failing monitors and jobs", href: "/docs/app/investigate/incidents", icon: Siren },
        { title: "AI SRE", description: "Investigations that cite evidence", href: "/product/ai-sre", icon: Sparkles },
        { title: "Connectors", description: "Prometheus, Grafana, Kubernetes", href: "/docs/app/investigate/connectors", icon: Cable },
      ],
    },
    {
      title: "Communicate",
      items: [
        { title: "Notifications", description: "Slack, Teams, email and more", href: "/docs/app/communicate/alerts", icon: BellRing },
        { title: "Status pages", description: "Incidents and subscriber updates", href: "/product/status-pages", icon: Tally4 },
      ],
    },
  ],
};

export const solutionsMenu: NavMenu = {
  label: "Solutions",
  groups: [
    {
      title: "By role",
      items: [
        { title: "Developers", description: "Ship tests and monitors with your code", href: "/solutions/developers", icon: Code },
        { title: "SRE and platform", description: "Catch outages, find the cause, update users", href: "/solutions/sre", icon: Layers },
        { title: "QA engineers", description: "Playwright and k6 suites that run on a schedule", href: "/solutions/qa", icon: ClipboardCheck },
        { title: "Engineering leaders", description: "Coverage, access and audit trail in one view", href: "/solutions/engineering-leaders", icon: Users },
      ],
    },
    {
      title: "Compare",
      items: [
        { title: "Supercheck vs Checkly", description: "Playwright monitoring, pricing and hosting", href: "/compare/checkly", icon: Scale },
        { title: "Supercheck vs Datadog", description: "Synthetic browser tests without the platform", href: "/compare/datadog", icon: Scale },
        { title: "Supercheck vs Better Stack", description: "Uptime, status pages and browser checks", href: "/compare/better-stack", icon: Scale },
        { title: "All comparisons", description: "Supercheck side by side with each vendor", href: "/compare", icon: ArrowLeftRight },
        { title: "All alternatives", description: "Options to Checkly, UptimeRobot, Pingdom, Statuspage and more", href: "/alternatives", icon: ArrowLeftRight },
      ],
    },
  ],
};

export const developersMenu: NavMenu = {
  label: "Developers",
  groups: [
    {
      title: "Build with Supercheck",
      items: [
        { title: "Documentation", description: "Concepts, guides and setup", href: "/docs/app/welcome", icon: BookOpen },
        { title: "CLI", description: "Monitoring as code from your terminal", href: "/docs/cli", icon: Terminal },
        { title: "API reference", description: "REST endpoints for every resource", href: "/docs/api", icon: Braces },
        { title: "MCP server", description: "Let AI tools read your project", href: "/docs/mcp", icon: Blocks },
        { title: "Free tools", description: "Check uptime, headers, DNS and more", href: "/tools", icon: Wrench },
        { title: "Blog", description: "Guides with working examples", href: "/blog", icon: Newspaper },
        { title: "Changelog", description: "What changed in each release", href: "/changelog", icon: History },
      ],
    },
  ],
};

export const navMenus: NavMenu[] = [productMenu, solutionsMenu, developersMenu];

export const isExternal = (href: string) => href.startsWith("http");
