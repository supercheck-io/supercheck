import catalog from "./plan-catalog.json";
import { trialFaqs } from "./trial-copy";

const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US")}`;
const plusCap = usd(catalog.plus.limits.defaultSpendingLimitCents);
const proCap = usd(catalog.pro.limits.defaultSpendingLimitCents);
const plusMax = usd(catalog.plus.monthlyPriceCents + catalog.plus.limits.defaultSpendingLimitCents);
const proMax = usd(catalog.pro.monthlyPriceCents + catalog.pro.limits.defaultSpendingLimitCents);
const proPrice = usd(catalog.pro.monthlyPriceCents);
const extraMember = usd(catalog.pro.extraMemberPriceCents);
const days = (n: number) => `${n.toLocaleString("en-US")} days`;
const plusLimits = catalog.plus.limits;
const proLimits = catalog.pro.limits;
const freeLimits = catalog.free.limits;

/** Usage and billing answers shown on both the in-app plan picker and the marketing pricing page. */
export const SHARED_PRICING_FAQS = [
  {
    question: "Does one subscription cover the projects in my organization?",
    answer:
      "Yes. Your account has one default organization, and all projects within it share your monthly subscription, usage allowances, member limits, and spending controls. You can create and switch projects without purchasing another subscription. Projects you join by invitation use their host team's plan and allowances separately; joining a paid team does not require a personal subscription. Only the host organization owner can manage billing.",
  },
  {
    question: "Where do Cloud checks run?",
    answer:
      "Uptime monitors (HTTP, SSL, ping, port, MCP) run from Europe, US East and Asia Pacific (Singapore). Browser synthetic monitors, Playwright tests and k6 load tests run in Europe. All of them can check any public URL worldwide. Enterprise can use custom locations.",
  },
  {
    question: "Do browser checks and k6 tests count once per location?",
    answer:
      "Browser and k6 execution is available in Europe only, so each run uses your browser minutes or VU-minutes once. If browser execution is enabled in more locations later, each location counts separately. Enterprise can use other locations.",
  },
  {
    question: "How are browser execution minutes measured?",
    answer:
      "Playwright tests and synthetic monitors share your minute allowance. Execution time is rounded to four decimal places in minutes per run, without a whole-minute minimum. A five-second run uses 0.0833 minutes. Browser checks currently run from one location (Europe). Each executed retry contributes usage, and if browser checks are enabled in more locations, each location counts separately. Failed or canceled executions can still consume compute usage. HTTP, SSL, ping, port, and MCP checks from any location do not consume Playwright minutes.",
  },
  {
    question: "How are load tests measured?",
    answer:
      "K6 usage is peak virtual users multiplied by execution duration in minutes, rounded up to a whole VU-minute per run. This can exceed accumulated active VU-time for ramping tests. Review your load profile and spending settings before running a large test.",
  },
  {
    question: "How do AI credits work?",
    answer:
      "Each plan includes a monthly pool of AI credits for test generation, test fixes, and failure analysis, subject to fair use. Automated bulk use and abuse are restricted. Your account shows your monthly allowance and remaining credits. Each accepted action reserves one credit before generation or analysis starts; the credit is returned if the AI produces no output. There are no AI credit overages; upgrade or wait for your next billing cycle when the pool is exhausted.",
  },
  {
    question: "What counts as an AI SRE investigation?",
    answer:
      "Full AI SRE investigations use a separate allowance from AI credits. Each completed full report consumes one investigation unit, without guaranteeing a diagnosis or resolution. Failed or timed-out full investigations and billing retries do not consume investigation units. AI SRE chat, triage, and evidence briefs do not consume investigation units.",
  },
  {
    question: "What happens if I exceed my limits?",
    answer:
      `Playwright minutes, K6 VU-minutes, and completed full AI SRE reports use the overage rates shown above, up to your monthly overage cap. AI credits are included, subject to fair use, with no overages. Monitor, project, and status-page limits require an upgrade rather than an overage payment. ${catalog.pro.name} includes ${catalog.pro.limits.maxTeamMembers} team members, and the owner can add more at ${extraMember} per extra member per month, prorated, up to ${catalog.pro.maxTotalMembers} members; on ${catalog.plus.name}, more members require an upgrade to ${catalog.pro.name}.`,
  },
  {
    question: "How can I control overage spending?",
    answer:
      `Every paid plan starts with a monthly overage cap and a hard stop: ${plusCap} on Plus and ${proCap} on Pro. With the default cap and hard stop, a month costs about ${plusMax} on Plus or ${proMax} on Pro at most before taxes, plus any extra ${catalog.pro.name} member seats. Raising the cap or turning off the hard stop allows more overage. The organization owner can raise or lower the cap, turn off the hard stop, or reset to the plan default in Organization admin, Subscription, Overage cap and alerts; admins see the cap read-only and can change alerts. Only the owner can manage the paid subscription. By default, alert emails go out when overage reaches 80%, 90% and 100% of the cap. The 90% email is sent only with the hard stop on, and the 100% email is always sent. In-flight execution usage can run slightly past the cap, so it is not an exact invoice cap. Plus with a full cap costs ${plusMax}, the same as the Pro price of ${proPrice}, so a team that regularly reaches the Plus cap should compare it with Pro.`,
  },
  {
    question: "What pauses when I reach my overage cap?",
    answer:
      "With the hard stop on, new browser (Playwright) checks, test and job runs, k6 load tests, and full AI SRE investigations pause until the owner raises the cap or your billing period resets. HTTP, website, ping, port, heartbeat, and MCP monitors keep running. With the hard stop off, usage keeps billing at the overage rates and alerts still go out.",
  },
  {
    question: "Do unused allowances roll over?",
    answer: "No. Execution minutes, AI credits, and AI SRE investigation allowances reset monthly on your billing date.",
  },
  {
    question: "What happens if I cancel?",
    answer:
      `Your plan stays active until the end of the period you paid for. Once that period ends, you move to the ${catalog.free.name} plan: your ${catalog.free.limits.maxMonitors} oldest uptime monitors keep running, checked every ${catalog.free.limits.minCheckIntervalMinutes} minutes from one location, and your oldest status page stays online on its Supercheck address. The rest is paused or archived, not deleted. Check details older than ${days(catalog.free.limits.dataRetentionDays)} are deleted, and other history follows normal data retention. When you subscribe again, everything the plan end changed is restored automatically, up to your new plan's limits. Monitors you paused yourself stay paused.`,
  },
  {
    question: "How long is check history kept?",
    answer:
      `Check details, the result of every individual check with its response time and error, are kept for at least ${days(plusLimits.dataRetentionDays)} on ${catalog.plus.name} and ${days(proLimits.dataRetentionDays)} on ${catalog.pro.name}. Uptime history is kept longer as hourly and daily summaries: hourly charts for ${days(plusLimits.aggregatedDataRetentionDays)} on ${catalog.plus.name} and ${days(proLimits.aggregatedDataRetentionDays)} on ${catalog.pro.name}, and daily uptime for at least ${days(catalog.minDailyAggregateRetentionDays)} on every plan, which is what a status page's 90-day uptime bar shows. Each status change (a monitor going down or recovering) is kept as well. Older data is deleted automatically and cannot be restored. Enterprise plans can have custom retention.`,
  },
];

export const PRICING_FAQS = [
  ...SHARED_PRICING_FAQS,
  {
    question: "Can I change plans?",
    answer:
      "The organization owner can change plans in Manage subscription. Review the effective date and any prorated charges in the Polar portal before confirming. If the new plan has lower limits, the newest monitors and published status pages above them are paused or archived; nothing is deleted, and you can choose which ones run by pausing others first.",
  },
  ...trialFaqs(),
  {
    question: "Do you offer enterprise plans?",
    answer:
      "Get in touch at hello@supercheck.io to discuss your requirements, usage allowances, support, SLA, and onboarding.",
  },
];

/** What a plan line is about; each pricing page maps it to an icon in that area's colour. */
export type PlanFeatureKind =
  | "monitors" | "browser" | "load" | "aiCredits" | "investigations" | "overageCap" | "concurrency" | "team"
  | "statusPages" | "support" | "allowances" | "locations" | "aiProvider" | "retention" | "sla" | "onboarding";

/** Area colour per kind, matching the app's product areas (DESIGN.md); shared so both pages colour lines alike. */
export const PLAN_FEATURE_TONE: Record<PlanFeatureKind, "monitor" | "automate" | "ai" | "organization" | "statuspage" | "communicate"> = {
  monitors: "monitor",
  browser: "automate",
  load: "automate",
  aiCredits: "ai",
  investigations: "ai",
  overageCap: "organization",
  concurrency: "automate",
  team: "organization",
  statusPages: "statuspage",
  support: "communicate",
  allowances: "organization",
  locations: "monitor",
  aiProvider: "ai",
  retention: "automate",
  sla: "organization",
  onboarding: "communicate",
};

export interface PlanFeature {
  kind: PlanFeatureKind;
  text: string;
  hint?: string;
}

/** Splits a leading amount ("3,000", "$70") from the rest so pages can set the number in the stronger weight. */
export function featureLead(text: string): [lead: string, rest: string] {
  const match = /^\$?\d[\d,.]*/.exec(text);
  return match ? [match[0], text.slice(match[0].length)] : ["", text];
}

/** Plan limits the feature list needs; the catalog's `limits` and the pricing API both supply them. */
export interface PlanFeatureLimits {
  maxMonitors: number;
  playwrightMinutesIncluded: number;
  k6VuMinutesIncluded: number;
  aiCreditsIncluded: number;
  sreInvestigationUnitsIncluded: number | string; // a decimal string in the catalog
  defaultSpendingLimitCents: number;
  runningCapacity: number;
  maxTeamMembers: number;
  maxProjects: number;
  maxStatusPages: number;
  maxStatusPageSubscribers: number;
}

const fmt = (value: number | string) => Number(value).toLocaleString("en-US");

/** The plan card feature lines, shared by the in-app plan picker and the marketing pricing page. */
/** `overageRates` (e.g. "$0.01/min Playwright") is shown under the cap where no overage table is on the page. */
export function planFeatureList(id: "plus" | "pro", limits: PlanFeatureLimits, overageRates?: string): PlanFeature[] {
  const members = `${fmt(limits.maxTeamMembers)} team members, ${fmt(limits.maxProjects)} projects`;
  return [
    { kind: "monitors", text: `${fmt(limits.maxMonitors)} monitors` },
    {
      kind: "browser",
      text: `${fmt(limits.playwrightMinutesIncluded)} Playwright minutes/month`,
      hint: `About ${fmt(limits.playwrightMinutesIncluded * 12)} five-second Playwright runs`,
    },
    { kind: "load", text: `${fmt(limits.k6VuMinutesIncluded)} k6 VU-minutes/month` },
    { kind: "aiCredits", text: `${fmt(limits.aiCreditsIncluded)} AI credits/month, fair use` },
    { kind: "investigations", text: `${fmt(limits.sreInvestigationUnitsIncluded)} completed AI SRE investigations/month` },
    {
      kind: "overageCap",
      text: `${usd(limits.defaultSpendingLimitCents)} default overage cap`,
      hint: overageRates ? `Overage: ${overageRates}. Hard stop at the cap; owners can change it.` : "Hard stop at the cap. Owners can change it.",
    },
    { kind: "concurrency", text: `${fmt(limits.runningCapacity)} concurrent runs` },
    id === "pro"
      ? { kind: "team", text: members, hint: `Then ${extraMember} per extra member per month, prorated, up to ${fmt(catalog.pro.maxTotalMembers)} members` }
      : { kind: "team", text: members },
    { kind: "statusPages", text: `${fmt(limits.maxStatusPages)} status pages with custom domains, ${fmt(limits.maxStatusPageSubscribers)} subscribers each` },
    { kind: "support", text: id === "pro" ? "Priority email support" : "Email support" },
  ];
}

const count = (n: number, one: string, many: string) => `${fmt(n)} ${n === 1 ? one : many}`;

export const FREE_PLAN_FEATURES: PlanFeature[] = [
  {
    kind: "monitors",
    text: `${count(freeLimits.maxMonitors, "uptime monitor", "uptime monitors")}, checked every ${fmt(freeLimits.minCheckIntervalMinutes)} minutes from one location`,
    hint: "HTTP, website and SSL, ping, port, heartbeat and MCP",
  },
  {
    kind: "statusPages",
    text: `${count(freeLimits.maxStatusPages, "status page", "status pages")} on its Supercheck address, up to ${fmt(freeLimits.maxStatusPageSubscribers)} subscribers`,
  },
  { kind: "team", text: `${count(freeLimits.maxTeamMembers, "member", "members")}, ${count(freeLimits.maxProjects, "project", "projects")}` },
  {
    kind: "retention",
    text: `${fmt(freeLimits.dataRetentionDays)} days of check details, ${fmt(freeLimits.aggregatedDataRetentionDays)} days of hourly charts`,
  },
];

export const ENTERPRISE_PLAN = {
  name: "Enterprise",
  description: "For organizations with custom volume, locations or compliance needs",
  features: [
    { kind: "allowances", text: "Custom allowances for monitors, minutes and investigations" },
    { kind: "locations", text: "Custom monitoring and execution locations" },
    { kind: "aiProvider", text: "Bring your own AI provider" },
    { kind: "retention", text: "Custom data retention" },
    { kind: "sla", text: "SLA with a dedicated account manager" },
    { kind: "onboarding", text: "Onboarding and training" },
  ] as PlanFeature[],
};

/** One-line plan basics shown under the plan grid on both pricing pages. */
export const PLAN_BASICS = [
  `Priced per organization; extra ${catalog.pro.name} seats billed per seat`,
  "Overage cap and usage alerts",
  "Cancel anytime",
];
