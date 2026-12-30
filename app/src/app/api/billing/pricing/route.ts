import catalog from "@/lib/billing/plan-catalog.json";
import { PRICING_FAQS } from "@/lib/billing/pricing-copy";
import { trialFaqs, trialHighlights, trialValues } from "@/lib/billing/trial-copy";
import { isTrialEnabled } from "@/lib/execution/trial-limits";
import { DEFAULT_OVERAGE_PRICING } from "@/lib/billing/pricing-defaults";
import { NextResponse } from "next/server";
import { db } from "@/utils/db";
import { planLimits, overagePricing } from "@/db/schema";
import { eq, or } from "drizzle-orm";
import { PLAN_PRICING } from "@/lib/feature-flags";
import { getEnabledLocations } from "@/lib/location-registry";

const PLAN_LIMIT_FALLBACKS = { plus: catalog.plus.limits, pro: catalog.pro.limits };

// The catalog stands in only for a missing plan row; a row with no default cap is uncapped.
/** Raw, hourly and daily windows; daily uptime is kept at least the catalog floor on every plan. */
function monitorRetentionLabel(row: { dataRetentionDays: number; aggregatedDataRetentionDays: number }) {
  const daily = Math.max(row.aggregatedDataRetentionDays, catalog.minDailyAggregateRetentionDays);
  return `${row.dataRetentionDays}d raw / ${row.aggregatedDataRetentionDays}d hourly / ${daily}d daily`;
}

function formatDefaultCap(row: { defaultSpendingLimitCents: number | null } | undefined, fallbackCents: number) {
  const cents = row ? row.defaultSpendingLimitCents : fallbackCents;
  return cents ? `$${cents / 100}/month` : "None";
}

/**
 * GET /api/billing/pricing
 * Get available subscription plans and pricing information from database
 */
export async function GET() {
  try {
    // Fetch plan limits — location lookup is best-effort; a missing
    // locations table (pre-migration) or transient DB error must not
    // take the entire pricing page down.
    const [plans, enabledLocations] = await Promise.all([
      db
        .select()
        .from(planLimits)
        .where(or(eq(planLimits.plan, "plus"), eq(planLimits.plan, "pro"))),
      getEnabledLocations().catch(
        () => [] as Awaited<ReturnType<typeof getEnabledLocations>>,
      ),
    ]);

    const locationsSummary =
      enabledLocations.length > 0
        ? `${enabledLocations.length} (${enabledLocations.map((l) => l.name).join(", ")})`
        : "Temporarily unavailable";

    // Validate that we have the required plans
    if (
      !plans.some((plan) => plan.plan === "plus") ||
      !plans.some((plan) => plan.plan === "pro")
    ) {
      console.error("[PRICING] No plans found in database. Run db:seed first.");
      return NextResponse.json(
        { error: "Pricing plans not configured. Please contact support." },
        { status: 503 },
      );
    }

    // Fetch overage pricing for Plus and Pro
    const overagePricingData = await db
      .select()
      .from(overagePricing)
      .where(
        or(eq(overagePricing.plan, "plus"), eq(overagePricing.plan, "pro")),
      );

    // Create a map for easy lookup
    const overagePricingMap = new Map(
      overagePricingData.map((item) => [item.plan, item]),
    );

    // Build pricing response from database data
    const pricingPlans = plans
      .filter((plan) => plan.plan === "plus" || plan.plan === "pro")
      .map((plan) => {
        const planType = plan.plan as "plus" | "pro";
        const overage = overagePricingMap.get(planType);

        // Presentation comes from the shared catalog; Polar owns the charge.
        const planInfo = {
          plus: {
            id: "plus",
            name: PLAN_PRICING.plus.name,
            price: PLAN_PRICING.plus.monthlyPriceCents / 100,
            interval: "month",
            description: catalog.plus.description,
          },
          pro: {
            id: "pro",
            name: PLAN_PRICING.pro.name,
            price: PLAN_PRICING.pro.monthlyPriceCents / 100,
            interval: "month",
            description: catalog.pro.description,
          },
        }[planType];

        return {
          ...planInfo,
          features: {
            monitors: plan.maxMonitors,
            playwrightMinutes: plan.playwrightMinutesIncluded,
            k6VuMinutes: plan.k6VuMinutesIncluded,
            aiCredits: plan.aiCreditsIncluded,
            sreInvestigationUnits: Number(plan.sreInvestigationUnitsIncluded),
            concurrentExecutions: plan.runningCapacity,
            queuedJobs: plan.queuedCapacity,
            teamMembers: plan.maxTeamMembers,
            organizations: 1, // One subscription covers one organization.
            projects: plan.maxProjects,
            statusPages: plan.maxStatusPages,
            statusPageSubscribers: plan.maxStatusPageSubscribers,
            monitorDataRetention: `${plan.dataRetentionDays} days raw / ${plan.aggregatedDataRetentionDays} days hourly / ${Math.max(plan.aggregatedDataRetentionDays, catalog.minDailyAggregateRetentionDays)} days daily uptime`,
            jobDataRetention: `${plan.jobDataRetentionDays} days`,
            customDomains: plan.customDomains,
            support:
              planType === "pro" ? "Priority email support" : "Email support",
            checkInterval: `1 min (Synthetic: ${catalog.syntheticMinIntervalMinutes} min)`,
            monitoringLocations: locationsSummary,
          },
          overagePricing: overage
            ? {
                playwrightMinutes: overage.playwrightMinutePriceCents / 100,
                k6VuMinutes: (overage.k6VuMinutePriceCentsOverride ?? overage.k6VuMinutePriceCents) / 100,
                aiCredits: DEFAULT_OVERAGE_PRICING[planType].aiCredits, // No paid AI overage.
                sreInvestigationUnits:
                  overage.sreInvestigationUnitPriceCents / 100,
              }
            : DEFAULT_OVERAGE_PRICING[planType],
        };
      });

    // Build feature comparison table from plan limits
    const featureComparison = [
      {
        category: "Monitoring",
        features: [
          {
            name: "Monitors",
            plus: plans.find((p) => p.plan === "plus")?.maxMonitors ?? PLAN_LIMIT_FALLBACKS.plus.maxMonitors,
            pro: plans.find((p) => p.plan === "pro")?.maxMonitors ?? PLAN_LIMIT_FALLBACKS.pro.maxMonitors,
            enterprise: "Custom",
          },
          {
            name: "Check Interval",
            plus: `1 min (Synthetic: ${catalog.syntheticMinIntervalMinutes} min)`,
            pro: `1 min (Synthetic: ${catalog.syntheticMinIntervalMinutes} min)`,
            enterprise: `1 min (Synthetic: ${catalog.syntheticMinIntervalMinutes} min)`,
          },
          {
            name: "Monitoring Locations",
            plus: locationsSummary,
            pro: locationsSummary,
            enterprise: locationsSummary,
          },
        ],
      },
      {
        category: "Testing",
        features: [
          {
            name: "Playwright Minutes",
            plus: `${plans.find((p) => p.plan === "plus")?.playwrightMinutesIncluded ?? PLAN_LIMIT_FALLBACKS.plus.playwrightMinutesIncluded}/month`,
            pro: `${plans.find((p) => p.plan === "pro")?.playwrightMinutesIncluded ?? PLAN_LIMIT_FALLBACKS.pro.playwrightMinutesIncluded}/month`,
            enterprise: "Custom",
          },
          {
            name: "K6 VU Minutes",
            plus: `${plans.find((p) => p.plan === "plus")?.k6VuMinutesIncluded ?? PLAN_LIMIT_FALLBACKS.plus.k6VuMinutesIncluded}/month`,
            pro: `${plans.find((p) => p.plan === "pro")?.k6VuMinutesIncluded ?? PLAN_LIMIT_FALLBACKS.pro.k6VuMinutesIncluded}/month`,
            enterprise: "Custom",
          },
          {
            name: "AI Credits",
            plus: `${plans.find((p) => p.plan === "plus")?.aiCreditsIncluded ?? PLAN_LIMIT_FALLBACKS.plus.aiCreditsIncluded}/month`,
            pro: `${plans.find((p) => p.plan === "pro")?.aiCreditsIncluded ?? PLAN_LIMIT_FALLBACKS.pro.aiCreditsIncluded}/month`,
            enterprise: "Custom",
          },
          {
            name: "Completed full AI SRE reports",
            plus: `${Number(plans.find((p) => p.plan === "plus")?.sreInvestigationUnitsIncluded ?? PLAN_LIMIT_FALLBACKS.plus.sreInvestigationUnitsIncluded)}/month`,
            pro: `${Number(plans.find((p) => p.plan === "pro")?.sreInvestigationUnitsIncluded ?? PLAN_LIMIT_FALLBACKS.pro.sreInvestigationUnitsIncluded)}/month`,
            enterprise: "Custom",
          },
          {
            name: "Default overage cap (hard stop)",
            plus: formatDefaultCap(plans.find((p) => p.plan === "plus"), PLAN_LIMIT_FALLBACKS.plus.defaultSpendingLimitCents),
            pro: formatDefaultCap(plans.find((p) => p.plan === "pro"), PLAN_LIMIT_FALLBACKS.pro.defaultSpendingLimitCents),
            enterprise: "Custom",
          },

          {
            name: "Concurrent Executions",
            plus: plans.find((p) => p.plan === "plus")?.runningCapacity ?? PLAN_LIMIT_FALLBACKS.plus.runningCapacity,
            pro: plans.find((p) => p.plan === "pro")?.runningCapacity ?? PLAN_LIMIT_FALLBACKS.pro.runningCapacity,
            enterprise: "Custom",
          },
          {
            name: "Queued Jobs",
            plus: plans.find((p) => p.plan === "plus")?.queuedCapacity ?? PLAN_LIMIT_FALLBACKS.plus.queuedCapacity,
            pro: plans.find((p) => p.plan === "pro")?.queuedCapacity ?? PLAN_LIMIT_FALLBACKS.pro.queuedCapacity,
            enterprise: "Custom",
          },
        ],
      },
      {
        category: "AI SRE",
        features: [
          { name: "Standalone AI SRE Copilot", plus: true, pro: true, enterprise: true },
          { name: "Incident-scoped Copilot", plus: true, pro: true, enterprise: true },
          { name: "Evidence graph and reports", plus: true, pro: true, enterprise: true },
          { name: "Report snapshots and feedback", plus: true, pro: true, enterprise: true },
          { name: "Read-only evidence integrations", plus: "Included", pro: "Included", enterprise: "Custom limits" },
          { name: "Private Agent support", plus: "Included", pro: "Included", enterprise: "Custom limits" },
        ],
      },
      {
        category: "Collaboration",
        features: [
          {
            name: "Team Members",
            plus: plans.find((p) => p.plan === "plus")?.maxTeamMembers ?? PLAN_LIMIT_FALLBACKS.plus.maxTeamMembers,
            pro: plans.find((p) => p.plan === "pro")?.maxTeamMembers ?? PLAN_LIMIT_FALLBACKS.pro.maxTeamMembers,
            enterprise: "Custom",
          },
          {
            name: "Projects",
            plus: plans.find((p) => p.plan === "plus")?.maxProjects ?? PLAN_LIMIT_FALLBACKS.plus.maxProjects,
            pro: plans.find((p) => p.plan === "pro")?.maxProjects ?? PLAN_LIMIT_FALLBACKS.pro.maxProjects,
            enterprise: "Custom",
          },
        ],
      },
      {
        category: "Status Pages",
        features: [
          {
            name: "Public Status Pages",
            plus: plans.find((p) => p.plan === "plus")?.maxStatusPages ?? PLAN_LIMIT_FALLBACKS.plus.maxStatusPages,
            pro: plans.find((p) => p.plan === "pro")?.maxStatusPages ?? PLAN_LIMIT_FALLBACKS.pro.maxStatusPages,
            enterprise: "Custom",
          },
          {
            name: "Custom Domains",
            plus: plans.find((p) => p.plan === "plus")?.customDomains ?? true,
            pro: plans.find((p) => p.plan === "pro")?.customDomains ?? true,
            enterprise: true,
          },
          {
            name: "Subscribers per Page",
            plus:
              plans.find((p) => p.plan === "plus")?.maxStatusPageSubscribers ??
              "1000",
            pro:
              plans.find((p) => p.plan === "pro")?.maxStatusPageSubscribers ??
              "10000",
            enterprise: "Custom",
          },
        ],
      },
      {
        category: "Data & Support",
        features: [
          {
            name: "Monitor Data Retention",
            plus: monitorRetentionLabel(plans.find((p) => p.plan === "plus") ?? PLAN_LIMIT_FALLBACKS.plus),
            pro: monitorRetentionLabel(plans.find((p) => p.plan === "pro") ?? PLAN_LIMIT_FALLBACKS.pro),
            enterprise: "Custom",
          },
          {
            name: "Job Runs Retention",
            plus: `${plans.find((p) => p.plan === "plus")?.jobDataRetentionDays ?? PLAN_LIMIT_FALLBACKS.plus.jobDataRetentionDays} days`,
            pro: `${plans.find((p) => p.plan === "pro")?.jobDataRetentionDays ?? PLAN_LIMIT_FALLBACKS.pro.jobDataRetentionDays} days`,
            enterprise: "Custom",
          },
          {
            name: "Support",
            plus: "Email",
            pro: "Priority email",
            enterprise: "Dedicated account manager",
          },
          {
            name: "CI/CD Integration",
            plus: true,
            pro: true,
            enterprise: true,
          },
          {
            name: "Cron Job Scheduling",
            plus: true,
            pro: true,
            enterprise: true,
          },
          {
            name: "Custom SLA",
            plus: false,
            pro: false,
            enterprise: true,
          },
          {
            name: "Onboarding & Training",
            plus: false,
            pro: false,
            enterprise: true,
          },
        ],
      },
    ];

    // Advertise the trial only while trials are actually granted (the same switch as signup): a page that
    // promises a free trial the signup flow will not give is worse than no mention at all.
    const trialOffered = isTrialEnabled();
    const trialQuestions = new Set(trialFaqs().map((faq) => faq.question));
    const faqs = trialOffered
      ? PRICING_FAQS
      : PRICING_FAQS.filter((faq) => !trialQuestions.has(faq.question));

    // Build overage pricing data from database
    const plusOverage = overagePricingMap.get("plus");
    const proOverage = overagePricingMap.get("pro");

    const overagePricingResponse = {
      plus: {
        playwrightMinutes: plusOverage
          ? plusOverage.playwrightMinutePriceCents / 100
          : DEFAULT_OVERAGE_PRICING.plus.playwrightMinutes,
        k6VuMinutes: plusOverage
          ? (plusOverage.k6VuMinutePriceCentsOverride ?? plusOverage.k6VuMinutePriceCents) / 100
          : DEFAULT_OVERAGE_PRICING.plus.k6VuMinutes,
        aiCredits: DEFAULT_OVERAGE_PRICING.plus.aiCredits,
        sreInvestigationUnits: plusOverage
          ? plusOverage.sreInvestigationUnitPriceCents / 100
          : DEFAULT_OVERAGE_PRICING.plus.sreInvestigationUnits,
      },
      pro: {
        playwrightMinutes: proOverage
          ? proOverage.playwrightMinutePriceCents / 100
          : DEFAULT_OVERAGE_PRICING.pro.playwrightMinutes,
        k6VuMinutes: proOverage ? (proOverage.k6VuMinutePriceCentsOverride ?? proOverage.k6VuMinutePriceCents) / 100 : DEFAULT_OVERAGE_PRICING.pro.k6VuMinutes,
        aiCredits: DEFAULT_OVERAGE_PRICING.pro.aiCredits,
        sreInvestigationUnits: proOverage
          ? proOverage.sreInvestigationUnitPriceCents / 100
          : DEFAULT_OVERAGE_PRICING.pro.sreInvestigationUnits,
      },
    };

    return NextResponse.json({
      plans: pricingPlans,
      featureComparison,
      faqs,
      trial: trialOffered ? { durationDays: trialValues().durationDays, highlights: trialHighlights() } : undefined,
      overagePricing: overagePricingResponse,
    });
  } catch (error) {
    console.error("Error fetching pricing information:", error);
    return NextResponse.json(
      { error: "Failed to fetch pricing information" },
      { status: 500 },
    );
  }
}
