import catalog from "../../../../app/src/lib/billing/plan-catalog.json";
import { trialFaqs, trialHighlights } from '../../../../app/src/lib/billing/trial-copy';
import { ENTERPRISE_PLAN, FREE_PLAN_FEATURES, PLAN_BASICS, PLAN_FEATURE_TONE, SHARED_PRICING_FAQS, featureLead, planFeatureList, type PlanFeature, type PlanFeatureKind } from '../../../../app/src/lib/billing/pricing-copy';
import React from 'react';
import Link from 'next/link';
import { Check, ChevronDown, Code, Database, Gauge, Globe, GraduationCap, Handshake, Layers, LifeBuoy, MapPin, ScanSearch, SlidersHorizontal, Sparkles, Tally4, Users, Wallet, type LucideIcon } from 'lucide-react';
import { SiteHeader } from '../../lib/layout.shared';
import { SiteFooter } from '../../components/site-footer';
import { primaryButton, secondaryButton } from '../../components/landing/ui';
import { MobileDetails } from '../../components/pricing/mobile-details';
import { VendorComparison } from '../../components/pricing/vendor-comparison';
import { SIGN_UP_URL, UPDATES_FORM_URL } from '../../lib/site-nav';
import { TrackOnMount } from '../../components/site-analytics';

const CONTACT_EMAIL = 'hello@supercheck.io';

function mailtoHref(subject: string, body?: string) {
    const params = [`subject=${encodeURIComponent(subject)}`];
    if (body) params.push(`body=${encodeURIComponent(body)}`);
    return `mailto:${CONTACT_EMAIL}?${params.join('&')}`;
}

const enterpriseHref = mailtoHref(
    'Supercheck Cloud Enterprise enquiry',
    'Hi, I would like to discuss Supercheck Cloud Enterprise. My team size, expected usage and locations are:\n',
);

const managedTestingHref = mailtoHref(
    'Supercheck managed testing enquiry',
    'Hi, I would like to discuss managed testing. Our app, what we want covered and our release schedule are:\n',
);

const fmt = (value: number | string) => Number(value).toLocaleString("en-US");
const usd = (cents: number) => `$${fmt(cents / 100)}`;
const minutes = (n: number) => (n === 1 ? '1 minute' : `${fmt(n)} minutes`);

const plans: {
    name: string;
    price?: string;
    period?: string;
    description: string;
    features: PlanFeature[];
    cta: string;
    ctaLink: string;
    highlighted: boolean;
}[] = [
    {
        name: catalog.free.name,
        price: `$${catalog.free.monthlyPriceCents / 100}`,
        description: catalog.free.description,
        features: FREE_PLAN_FEATURES,
        cta: 'Start free',
        ctaLink: SIGN_UP_URL,
        highlighted: false,
    },
    {
        name: catalog.plus.name,
        price: `$${catalog.plus.monthlyPriceCents / 100}`,
        period: '/month',
        description: catalog.plus.description,
        features: planFeatureList('plus', catalog.plus.limits),
        cta: 'Start free trial',
        ctaLink: SIGN_UP_URL,
        highlighted: false,
    },
    {
        name: catalog.pro.name,
        price: `$${catalog.pro.monthlyPriceCents / 100}`,
        period: '/month',
        description: catalog.pro.description,
        features: planFeatureList('pro', catalog.pro.limits),
        cta: 'Start free trial',
        ctaLink: SIGN_UP_URL,
        highlighted: true,
    },
    {
        ...ENTERPRISE_PLAN,
        cta: 'Contact sales',
        ctaLink: enterpriseHref,
        highlighted: false,
    },
];

const overagePricing = [
    { metric: 'Playwright minute', plus: `$${(catalog.plus.overageCents.playwrightMinutes / 100).toFixed(3)}`, pro: `$${(catalog.pro.overageCents.playwrightMinutes / 100).toFixed(3)}` },
    { metric: 'k6 VU-minute', plus: `$${(catalog.plus.overageCents.k6VuMinutes / 100).toFixed(3)} ($${(catalog.plus.overageCents.k6VuMinutes * 10).toLocaleString("en-US")} per 1,000)`, pro: `$${(catalog.pro.overageCents.k6VuMinutes / 100).toFixed(3)} ($${(catalog.pro.overageCents.k6VuMinutes * 10).toLocaleString("en-US")} per 1,000)` },
    { metric: 'AI SRE investigation (completed)', plus: `$${(catalog.plus.overageCents.sreInvestigationUnits / 100).toFixed(2)}`, pro: `$${(catalog.pro.overageCents.sreInvestigationUnits / 100).toFixed(2)}` },
    { metric: 'AI credits', plus: 'No overage', pro: 'No overage' },
    { metric: 'Default monthly overage cap, with a hard stop', plus: usd(catalog.plus.limits.defaultSpendingLimitCents), pro: usd(catalog.pro.limits.defaultSpendingLimitCents) },
];

const CHECK = '✓';
const NONE = '—';
const CUSTOM = 'Custom';

interface ComparisonItem {
    name: string;
    hint?: string;
    free: string;
    plus: string;
    pro: string;
    enterprise: string;
}

const comparisonFeatures: { category: string; description: string; icon: LucideIcon; items: ComparisonItem[] }[] = [
    {
        category: 'Usage limits', description: 'What each plan includes every month, and where checks run.', icon: Gauge, items: [
            { name: 'Monitors', free: `${Number(catalog.free.limits.maxMonitors).toLocaleString("en-US")} uptime`, plus: `${Number(catalog.plus.limits.maxMonitors).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.maxMonitors).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'Playwright minutes/month', hint: 'Shared by Playwright tests and synthetic monitors', free: NONE, plus: `${Number(catalog.plus.limits.playwrightMinutesIncluded).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.playwrightMinutesIncluded).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'k6 VU minutes/month', free: NONE, plus: `${Number(catalog.plus.limits.k6VuMinutesIncluded).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.k6VuMinutesIncluded).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'AI credits/month', hint: 'Included, subject to fair use. No overage charges.', free: NONE, plus: `${Number(catalog.plus.limits.aiCreditsIncluded).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.aiCreditsIncluded).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'AI SRE investigations/month', hint: 'Only completed investigation reports count', free: NONE, plus: `${Number(catalog.plus.limits.sreInvestigationUnitsIncluded).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.sreInvestigationUnitsIncluded).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'Default overage cap', hint: 'Hard stop at the cap. Owners can raise or lower the cap, or turn off the hard stop.', free: NONE, plus: usd(catalog.plus.limits.defaultSpendingLimitCents), pro: usd(catalog.pro.limits.defaultSpendingLimitCents), enterprise: CUSTOM },
            { name: 'Read-only evidence connectors', hint: 'AI SRE reads logs, metrics, traces and deploys from GitHub, Kubernetes, Prometheus, Grafana, Sentry, Datadog and more', free: NONE, plus: 'Included', pro: 'Included', enterprise: CUSTOM },
            { name: 'Private Agent support', hint: 'Run connectors inside your own network without opening inbound access', free: NONE, plus: 'Included', pro: 'Included', enterprise: CUSTOM },
            { name: 'Concurrent runs', hint: 'Tests and jobs that run at once. Extra runs wait in the queue, up to the queued-runs limit.', free: NONE, plus: `${Number(catalog.plus.limits.runningCapacity).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.runningCapacity).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'Queued runs', free: NONE, plus: `${Number(catalog.plus.limits.queuedCapacity).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.queuedCapacity).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'Minimum check interval', free: minutes(catalog.free.limits.minCheckIntervalMinutes), plus: minutes(catalog.plus.limits.minCheckIntervalMinutes), pro: minutes(catalog.pro.limits.minCheckIntervalMinutes), enterprise: CUSTOM },
            { name: 'Minimum synthetic check interval', free: NONE, plus: `${catalog.syntheticMinIntervalMinutes} minutes`, pro: `${catalog.syntheticMinIntervalMinutes} minutes`, enterprise: CUSTOM },
            { name: 'HTTP, SSL, ping, port and MCP monitoring locations', free: 'One location', plus: 'Europe, US East, Asia Pacific (Singapore)', pro: 'Europe, US East, Asia Pacific (Singapore)', enterprise: CUSTOM },
            { name: 'Browser checks, Playwright tests and k6 execution', free: NONE, plus: 'Europe', pro: 'Europe', enterprise: CUSTOM },
        ]
    },
    {
        category: 'AI SRE', description: 'Copilot and evidence-backed incident investigations.', icon: Sparkles, items: [
            { name: 'Standalone AI SRE Copilot', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Incident-scoped Copilot', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Evidence graph and reports', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Report snapshots and feedback', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Bring-your-own AI provider', free: NONE, plus: NONE, pro: NONE, enterprise: 'On request' },
        ]
    },
    {
        category: 'Team and projects', description: 'People, projects and public status pages.', icon: Users, items: [
            { name: 'Team members', free: `${Number(catalog.free.limits.maxTeamMembers).toLocaleString("en-US")}`, plus: `${Number(catalog.plus.limits.maxTeamMembers).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.maxTeamMembers).toLocaleString("en-US")}, then ${usd(catalog.pro.extraMemberPriceCents)}/member/month up to ${fmt(catalog.pro.maxTotalMembers)}`, enterprise: CUSTOM },
            { name: 'Projects', free: `${Number(catalog.free.limits.maxProjects).toLocaleString("en-US")}`, plus: `${Number(catalog.plus.limits.maxProjects).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.maxProjects).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'Status pages', free: `${Number(catalog.free.limits.maxStatusPages).toLocaleString("en-US")}`, plus: `${Number(catalog.plus.limits.maxStatusPages).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.maxStatusPages).toLocaleString("en-US")}`, enterprise: CUSTOM },
            { name: 'Subscribers per status page', free: `${Number(catalog.free.limits.maxStatusPageSubscribers).toLocaleString("en-US")}`, plus: `${Number(catalog.plus.limits.maxStatusPageSubscribers).toLocaleString("en-US")}`, pro: `${Number(catalog.pro.limits.maxStatusPageSubscribers).toLocaleString("en-US")}`, enterprise: CUSTOM },
        ]
    },
    {
        category: 'Data retention', description: 'How long results and history are kept.', icon: Database, items: [
            { name: 'Check details', hint: 'Every individual check result with its response and error', free: `${Number(catalog.free.limits.dataRetentionDays).toLocaleString("en-US")} days`, plus: `${Number(catalog.plus.limits.dataRetentionDays).toLocaleString("en-US")} days`, pro: `${Number(catalog.pro.limits.dataRetentionDays).toLocaleString("en-US")} days`, enterprise: CUSTOM },
            { name: 'Hourly charts', hint: 'Hourly response time and uptime charts', free: `${Number(catalog.free.limits.aggregatedDataRetentionDays).toLocaleString("en-US")} days`, plus: `${Number(catalog.plus.limits.aggregatedDataRetentionDays).toLocaleString("en-US")} days`, pro: `${Number(catalog.pro.limits.aggregatedDataRetentionDays).toLocaleString("en-US")} days`, enterprise: CUSTOM },
            { name: 'Daily uptime history', hint: 'Daily uptime behind long-range charts and the 90-day status page bar', free: `${Math.max(catalog.free.limits.aggregatedDataRetentionDays, catalog.minDailyAggregateRetentionDays).toLocaleString("en-US")} days`, plus: `${Math.max(catalog.plus.limits.aggregatedDataRetentionDays, catalog.minDailyAggregateRetentionDays).toLocaleString("en-US")} days`, pro: `${Math.max(catalog.pro.limits.aggregatedDataRetentionDays, catalog.minDailyAggregateRetentionDays).toLocaleString("en-US")} days`, enterprise: CUSTOM },
            { name: 'Job run history', free: `${Number(catalog.free.limits.jobDataRetentionDays).toLocaleString("en-US")} days`, plus: `${Number(catalog.plus.limits.jobDataRetentionDays).toLocaleString("en-US")} days`, pro: `${Number(catalog.pro.limits.jobDataRetentionDays).toLocaleString("en-US")} days`, enterprise: CUSTOM },
        ]
    },
    {
        category: 'Features and support', description: 'Everything else, by plan.', icon: LifeBuoy, items: [
            { name: 'Custom domains', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'CI/CD integration', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Cron job scheduling', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Requirements and coverage tracking', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Supercheck Recorder (Chrome and Edge)', free: NONE, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Variables, secrets and file data', free: CHECK, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Role-based access and audit log', free: CHECK, plus: CHECK, pro: CHECK, enterprise: CHECK },
            { name: 'Support', free: 'Community', plus: 'Email', pro: 'Priority email', enterprise: 'Custom SLA' },
            { name: 'Dedicated account manager', free: NONE, plus: NONE, pro: NONE, enterprise: CHECK },
            { name: 'Onboarding and training', free: NONE, plus: NONE, pro: NONE, enterprise: CHECK },
        ]
    },
];

function ComparisonCell({ value }: { value: string }) {
    if (value === CHECK) {
        return (
            <>
                <Check aria-hidden="true" className="mx-auto size-4 text-fd-foreground" />
                <span className="sr-only">Included</span>
            </>
        );
    }
    if (value === NONE) {
        return (
            <>
                <span aria-hidden="true" className="text-fd-muted-foreground">{NONE}</span>
                <span className="sr-only">Not included</span>
            </>
        );
    }
    return <>{value}</>;
}

const trial = catalog.trial;

const faqs = [
    ...trialFaqs(),
    ...SHARED_PRICING_FAQS,
    {
        question: 'Can I change plans?',
        answer: 'You can change plans in the billing portal. Review the effective date and any prorated charge before confirming. If the new plan has lower limits, the newest monitors and published status pages above them are paused or archived; nothing is deleted, and you can choose which ones run by pausing others first.',
    },
];

const productJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: 'Supercheck Cloud',
    description: 'Managed Playwright testing, k6 load testing, uptime monitoring, status pages and AI SRE investigations.',
    brand: { '@type': 'Brand', name: 'Supercheck' },
    offers: (['free', 'plus', 'pro'] as const).map((id) => ({
        '@type': 'Offer',
        name: catalog[id].name,
        description: catalog[id].description,
        price: (catalog[id].monthlyPriceCents / 100).toFixed(2),
        priceCurrency: 'USD',
        availability: 'https://schema.org/InStock',
        priceSpecification: {
            '@type': 'UnitPriceSpecification',
            price: (catalog[id].monthlyPriceCents / 100).toFixed(2),
            priceCurrency: 'USD',
            billingDuration: 'P1M',
            unitText: 'organization per month',
        },
        url: 'https://supercheck.io/pricing',
    })),
};

const faqJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqs.map((faq) => ({
        '@type': 'Question',
        name: faq.question,
        acceptedAnswer: { '@type': 'Answer', text: faq.answer },
    })),
};

function FAQItem({ question, answer }: { question: string; answer: string }) {
    return (
        <details className="group border-b border-fd-border last:border-0">
            <summary className="w-full flex cursor-pointer list-none items-center justify-between px-6 py-4 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary [&::-webkit-details-marker]:hidden">
                <span className="text-sm font-medium">{question}</span>
                <ChevronDown aria-hidden="true" className="w-4 h-4 text-fd-muted-foreground transition-transform flex-shrink-0 ml-4 group-open:rotate-180" />
            </summary>
            <div className="px-6 pb-4 text-fd-muted-foreground text-sm">
                {answer}
            </div>
        </details>
    );
}

const sectionHeading = 'text-3xl font-semibold tracking-tight';

/** Same icons and area colours as the in-app plan picker (app/src/components/billing/pricing-tier-card.tsx). */
const FEATURE_ICON: Record<PlanFeatureKind, LucideIcon> = {
    monitors: Globe,
    browser: Code,
    load: Gauge,
    aiCredits: Sparkles,
    investigations: ScanSearch,
    overageCap: Wallet,
    concurrency: Layers,
    team: Users,
    statusPages: Tally4,
    support: LifeBuoy,
    allowances: SlidersHorizontal,
    locations: MapPin,
    aiProvider: Sparkles,
    retention: Database,
    sla: Handshake,
    onboarding: GraduationCap,
};

const TONE_TEXT = {
    monitor: 'text-monitor',
    automate: 'text-automate',
    ai: 'text-ai',
    organization: 'text-organization',
    statuspage: 'text-statuspage',
    communicate: 'text-communicate',
} as const;

function CheckIcon() {
    return (
        <Check aria-hidden="true" className="mt-1 size-4 shrink-0 text-fd-muted-foreground" />
    );
}

export default function PricingPage() {
    return (
        <div className="min-h-screen bg-fd-background">
            <TrackOnMount event="pricing_viewed" />
            <script
                type="application/ld+json"
                dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd).replace(/</g, '\\u003c') }}
            />
            <script
                type="application/ld+json"
                dangerouslySetInnerHTML={{ __html: JSON.stringify(productJsonLd).replace(/</g, '\\u003c') }}
            />
            <SiteHeader />

            <main className="mx-auto w-full max-w-6xl px-4 pt-16 pb-24 sm:px-6 md:pt-20">
                <div className="mb-12 max-w-3xl">
                    <p className="text-sm font-medium text-fd-muted-foreground">Supercheck Cloud</p>
                    <h1 className="mt-3 text-balance text-4xl font-semibold tracking-tight sm:text-5xl md:text-6xl md:leading-[1.05]">
                        Simple plans for Cloud.
                    </h1>
                    <p className="mt-5 max-w-2xl text-pretty text-lg text-fd-muted-foreground">
                        Start with a {trial.durationDays}-day free trial, no card required. After it, stay on Free or pick a plan.
                    </p>
                    <details className="group mt-4">
                        <summary className="inline-flex min-h-6 cursor-pointer list-none items-center gap-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary [&::-webkit-details-marker]:hidden">
                            What the trial includes
                            <ChevronDown aria-hidden="true" className="size-4 text-fd-muted-foreground transition-transform group-open:rotate-180" />
                        </summary>
                        <ul className="mt-4 grid gap-2 text-sm sm:grid-cols-2">
                            {trialHighlights().map((highlight) => (
                                <li key={highlight} className="flex items-start gap-3 leading-6">
                                    <CheckIcon />
                                    <span>{highlight}</span>
                                </li>
                            ))}
                        </ul>
                        <p className="mt-3 text-sm text-fd-muted-foreground">Custom domains are on paid plans.</p>
                    </details>
                    <nav aria-label="Pricing sections" className="mt-6 flex flex-wrap gap-x-6 gap-y-3 text-sm font-medium">
                        <a href="#compare" className="inline-flex min-h-6 items-center text-fd-primary hover:underline">Compare plans</a>
                        <a href="#overage" className="inline-flex min-h-6 items-center text-fd-primary hover:underline">Overage rates</a>
                        <a href="#faq" className="inline-flex min-h-6 items-center text-fd-primary hover:underline">Questions</a>
                        <Link href="/docs/app/admin/subscription" className="inline-flex min-h-6 items-center text-fd-primary hover:underline">How billing works</Link>
                    </nav>
                </div>

                <div id="plans" className="grid scroll-mt-20 overflow-hidden rounded-xl border border-fd-border sm:grid-cols-2 lg:grid-cols-4">
                    {plans.map((plan) => (
                        <div
                            key={plan.name}
                            className={`flex flex-col border-fd-border p-6 sm:p-8 [&:not(:first-child)]:border-t sm:[&:nth-child(even)]:border-l sm:[&:nth-child(2)]:border-t-0 lg:[&:not(:first-child)]:border-t-0 lg:[&:not(:first-child)]:border-l bg-fd-background`}
                        >
                            <h2 className="flex h-6 items-center gap-2 text-sm font-medium">
                                {plan.name}
                                {plan.highlighted && (
                                    <span className="rounded-full border border-fd-border px-2 py-0.5 text-xs font-medium text-fd-muted-foreground">Recommended</span>
                                )}
                            </h2>
                            {/* Fixed height so the smaller "Custom" keeps the taglines in line with the priced plans. */}
                            <div className="mt-4 flex h-12 items-baseline gap-1.5">
                                <span className={`font-semibold tracking-tight ${plan.price ? 'text-5xl' : 'text-3xl'}`}>{plan.price ?? 'Custom'}</span>
                                {plan.period && <span className="text-sm text-fd-muted-foreground">{plan.period}</span>}
                            </div>
                            <p className="mt-4 min-h-10 max-w-xs text-pretty text-fd-muted-foreground">{plan.description}</p>
                            <ul className="mt-6 flex-1 space-y-3 border-t border-fd-border pt-6">
                                {plan.features.map(({ kind, text, hint }) => {
                                    const Icon = FEATURE_ICON[kind];
                                    const [lead, rest] = featureLead(text);
                                    return (
                                        <li key={text} className="flex items-start gap-3 text-sm leading-6">
                                            <Icon aria-hidden="true" className={`mt-1 size-4 shrink-0 ${TONE_TEXT[PLAN_FEATURE_TONE[kind]]}`} />
                                            <span className="min-w-0">
                                                {lead && <span className="font-semibold">{lead}</span>}
                                                {rest}
                                                {hint && <span className="block text-xs text-fd-muted-foreground">{hint}</span>}
                                            </span>
                                        </li>
                                    );
                                })}
                            </ul>
                            <Link href={plan.ctaLink} className={`mt-8 w-full sm:w-auto sm:self-start ${plan.highlighted ? primaryButton : secondaryButton}`}>
                                {plan.cta}
                            </Link>
                        </div>
                    ))}
                </div>

                <ul aria-label="Plan basics" className="mt-6 flex flex-col items-start gap-x-6 gap-y-2 text-sm text-fd-muted-foreground sm:flex-row sm:flex-wrap sm:justify-center">
                    {PLAN_BASICS.map((item) => (
                        <li key={item} className="flex items-center gap-2">
                            <Check aria-hidden="true" className="size-4 text-fd-muted-foreground" />
                            {item}
                        </li>
                    ))}
                </ul>
                <p className="mt-3 text-center text-xs text-fd-muted-foreground">
                    Prices in USD, before tax. Usage above the allowance is billed at the{' '}
                    <a href="#overage" className="underline underline-offset-4 hover:text-fd-foreground">overage rates</a>.
                </p>

                <section id="compare" aria-labelledby="compare-heading" className="mt-24 scroll-mt-20">
                    <h2 id="compare-heading" className={sectionHeading}>Compare plans</h2>
                    <MobileDetails summary="Compare all plan limits" anchor="compare">
                        <div className="mt-6 space-y-6 md:hidden">
                            {comparisonFeatures.map((category) => (
                                <div key={category.category} className="rounded-xl border border-fd-border">
                                    <h3 className="flex items-center gap-2 border-b border-fd-border px-4 py-3 text-sm font-medium">
                                        <category.icon aria-hidden="true" className="size-4 text-fd-muted-foreground" />
                                        {category.category}
                                    </h3>
                                    <dl className="divide-y divide-fd-border">
                                        {category.items.map((item) => (
                                            <div key={item.name} className="px-4 py-3">
                                                <dt className="text-sm">
                                                    {item.name}
                                                    {item.hint && <span className="block text-xs text-fd-muted-foreground">{item.hint}</span>}
                                                </dt>
                                                <dd className="mt-1.5 grid grid-cols-2 gap-2 text-center text-sm">
                                                    {([['Free', item.free], ['Plus', item.plus], ['Pro', item.pro], ['Enterprise', item.enterprise]] as const).map(([plan, value]) => (
                                                        <span key={plan} className="rounded-md bg-fd-muted/40 px-2 py-1.5">
                                                            <span className="block text-[11px] text-fd-muted-foreground">{plan}</span>
                                                            <ComparisonCell value={value} />
                                                        </span>
                                                    ))}
                                                </dd>
                                            </div>
                                        ))}
                                    </dl>
                                </div>
                            ))}
                        </div>
                        {/* No overflow wrapper on desktop, so the plan names stay pinned under the site header while scrolling. */}
                        <table className="mt-6 hidden w-full table-fixed text-sm md:table" aria-label="Full plan feature comparison">
                            <thead>
                                <tr>
                                    <th scope="col" className="sticky top-14 z-10 w-1/3 border-b border-fd-border bg-fd-background py-4 pr-6 text-left text-sm font-normal text-fd-muted-foreground">Feature</th>
                                    {['Free', 'Plus', 'Pro', 'Enterprise'].map((plan) => (
                                        <th key={plan} scope="col" className="sticky top-14 z-10 border-b border-fd-border bg-fd-background px-4 py-4 text-center text-xl font-medium tracking-tight">{plan}</th>
                                    ))}
                                </tr>
                            </thead>
                            {comparisonFeatures.map((category) => (
                                <tbody key={category.category}>
                                    <tr>
                                        <th scope="colgroup" colSpan={5} className="pt-12 pb-4 text-left font-normal">
                                            <span className="flex items-center gap-2 text-xl font-medium tracking-tight">
                                                <category.icon aria-hidden="true" className="size-5 text-fd-muted-foreground" />
                                                {category.category}
                                            </span>
                                            <span className="mt-1 block text-sm text-fd-muted-foreground">{category.description}</span>
                                        </th>
                                    </tr>
                                    {category.items.map((item) => (
                                        <tr key={item.name} className="border-t border-fd-border">
                                            <th scope="row" className="py-3.5 pr-6 text-left font-normal">
                                                {item.name}
                                                {item.hint && <span className="block max-w-sm text-xs text-fd-muted-foreground">{item.hint}</span>}
                                            </th>
                                            <td className="px-4 py-3.5 text-center"><ComparisonCell value={item.free} /></td>
                                            <td className="px-4 py-3.5 text-center"><ComparisonCell value={item.plus} /></td>
                                            <td className="px-4 py-3.5 text-center"><ComparisonCell value={item.pro} /></td>
                                            <td className="px-4 py-3.5 text-center"><ComparisonCell value={item.enterprise} /></td>
                                        </tr>
                                    ))}
                                </tbody>
                            ))}
                        </table>
                    </MobileDetails>
                </section>

                <section id="overage" aria-labelledby="overage-heading" className="mt-24 scroll-mt-20">
                    <div className="max-w-3xl">
                        <h2 id="overage-heading" className={sectionHeading}>Overage rates</h2>
                        <p className="mt-3 text-fd-muted-foreground">
                            Charged only for usage beyond your monthly allowance. Every paid plan starts with an overage cap and a hard stop.
                        </p>
                    </div>
                    <MobileDetails summary="Show overage rates and caps" anchor="overage">
                        <ul className="mt-4 max-w-3xl list-disc space-y-2 pl-5 text-fd-muted-foreground">
                            <li>At the default cap, a month costs at most about {usd(catalog.plus.monthlyPriceCents + catalog.plus.limits.defaultSpendingLimitCents)} on {catalog.plus.name} or {usd(catalog.pro.monthlyPriceCents + catalog.pro.limits.defaultSpendingLimitCents)} on {catalog.pro.name}, before tax and any extra {catalog.pro.name} seats.</li>
                            <li>At the cap, new browser checks, test and job runs, k6 load tests and full AI SRE investigations pause. HTTP, website, ping, port, heartbeat and MCP monitors keep running.</li>
                            <li>Owners can raise the cap or turn off the hard stop. Runs already in progress can go slightly past the cap.</li>
                        </ul>
                        <div className="relative mt-8 max-w-3xl overflow-x-auto rounded-xl border border-fd-border" role="region" aria-label="Usage overage pricing" tabIndex={0}>
                            <table className="w-full text-sm" aria-label="Usage overage rates">
                                <thead>
                                    <tr className="border-b border-fd-border">
                                        <th className="px-6 py-4 text-left font-medium">Usage</th>
                                        <th className="px-6 py-4 text-right font-medium">Plus</th>
                                        <th className="px-6 py-4 text-right font-medium">Pro</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {overagePricing.map((item) => (
                                        <tr key={item.metric} className="border-b border-fd-border last:border-0">
                                            <th scope="row" className="px-6 py-3 text-left font-normal">{item.metric}</th>
                                            <td className="px-6 py-3 text-right tabular-nums">{item.plus}</td>
                                            <td className="px-6 py-3 text-right tabular-nums">{item.pro}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </MobileDetails>
                </section>

                <section id="faq" aria-labelledby="faq-heading" className="mt-24 grid scroll-mt-20 gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                    <div>
                        <h2 id="faq-heading" className={sectionHeading}>Frequently asked questions</h2>
                        <p className="mt-3 text-fd-muted-foreground">
                            Something else? Email{' '}
                            <a href={mailtoHref('Supercheck question')} className="underline underline-offset-4 hover:text-fd-foreground">{CONTACT_EMAIL}</a>.
                        </p>
                        {UPDATES_FORM_URL && (
                            <p className="mt-3 text-fd-muted-foreground">
                                Want to hear about new plans and features?{' '}
                                <a href={UPDATES_FORM_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4 hover:text-fd-foreground">Get email updates<span className="sr-only"> (opens in a new tab)</span></a>
                                , only when there&apos;s real news.
                            </p>
                        )}
                    </div>
                    <div className="rounded-xl border border-fd-border">
                        {faqs.map((faq) => (
                            <FAQItem key={faq.question} question={faq.question} answer={faq.answer} />
                        ))}
                    </div>
                </section>

                <VendorComparison />

                <section aria-labelledby="managed-testing-heading" className="mt-24 flex flex-col gap-4 rounded-xl border border-fd-border p-6 sm:flex-row sm:items-center sm:justify-between sm:p-8">
                    <div className="max-w-2xl">
                        <h2 id="managed-testing-heading" className="text-lg font-semibold">Want us to write and run your tests?</h2>
                        <p className="mt-1 text-sm text-fd-muted-foreground">
                            Managed testing: our team writes your Playwright tests and monitors and runs them in Supercheck for you.
                        </p>
                    </div>
                    <a href={managedTestingHref} className={`w-full shrink-0 sm:w-auto ${secondaryButton}`}>
                        Talk to us
                    </a>
                </section>
            </main>

            <SiteFooter />
        </div>
    );
}
