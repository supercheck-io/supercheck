import { NextResponse } from "next/server";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { polarUsageService, type UsageMetrics } from "@/lib/services/polar-usage.service";
import { subscriptionService } from "@/lib/services/subscription-service";

/**
 * GET /api/billing/usage
 * Get detailed usage metrics for the active organization
 */
export async function GET() {
  try {
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    if (isCliAuth) return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });

    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization found" },
        { status: 400 }
      );
    }

    // Subscription, spending and usage figures are for org admins and owners only.
    const orgRole = await getUserOrgRole(userId, organizationId);
    if (orgRole !== Role.ORG_ADMIN && orgRole !== Role.ORG_OWNER) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    const metrics = await polarUsageService.getUsageMetrics(organizationId);
    const usage = await withPlanUsage(organizationId, metrics);
    // Reuse the metrics above instead of computing the same usage a second time. A trial or an ended subscription
    // has no overage, so its spending must not come from stale paid counters.
    const spendingStatus = await polarUsageService.getSpendingStatus(organizationId, undefined, usage);

    return NextResponse.json({
      organizationId,
      usage,
      spending: {
        currentDollars: spendingStatus.currentSpendingCents / 100,
        limitDollars:
          spendingStatus.limitCents !== null
            ? spendingStatus.limitCents / 100
            : null,
        limitEnabled: spendingStatus.limitEnabled,
        hardStopEnabled: spendingStatus.hardStopEnabled,
        percentageUsed: spendingStatus.percentageUsed,
        isAtLimit: spendingStatus.isAtLimit,
        remainingDollars:
          spendingStatus.remainingCents !== null
            ? spendingStatus.remainingCents / 100
            : null,
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error fetching usage metrics:", error);
    return NextResponse.json(
      { error: "Failed to fetch usage metrics" },
      { status: 500 }
    );
  }
}

/**
 * Usage as /api/billing/current reports it. A trial is metered by its own entitlement, not the billing counters. An
 * ended subscription has no allowances, so its old counters are not overage: they would show a reached cap.
 */
async function withPlanUsage(organizationId: string, metrics: UsageMetrics): Promise<UsageMetrics> {
  const plan = await subscriptionService.getOrganizationPlanSafe(organizationId);
  if (plan.id !== "trial" && plan.id !== "blocked") return metrics;
  const counters = plan.id === "trial" ? await subscriptionService.getUsageSafe(organizationId) : metrics;
  const pct = (used: number, included: number) => (included > 0 ? Math.min(100, Math.floor((used / included) * 100)) : 0);
  const row = (t: { used: number; included: number }) => ({ used: t.used, included: t.included, overage: 0, overageCostCents: 0, percentage: pct(t.used, t.included) });
  return {
    ...metrics,
    playwrightMinutes: row(counters.playwrightMinutes),
    k6VuMinutes: row(counters.k6VuMinutes),
    aiCredits: row(counters.aiCredits),
    sreInvestigations: row(counters.sreInvestigations),
    totalOverageCostCents: 0,
  };
}
