/**
 * Subscription Service
 * Manages organization subscriptions, plan limits, and usage tracking
 */

import { db } from "@/utils/db";
import { billingSettings, organization, planLimits, usageEvents, type SubscriptionPlan } from "@/db/schema";
import { and, eq, gte, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { isPolarEnabled, getPolarConfig } from "@/lib/feature-flags";
import { POLAR_API_VERSION } from "@/lib/billing/polar-client";
import { CLOSED_USAGE_PERIOD_ERROR, REJECTED_USAGE_EVENT_ERROR } from "@/lib/billing/reconciliation-status";
import { getActiveTrial, getTrialUsage, trialPlanLimits } from "@/lib/execution/trial-limits";
import { countSeatsInUse, effectiveMemberLimit } from "@/lib/billing/member-seats";

// Constants for configuration
export { POLAR_API_VERSION };
const POLAR_API_TIMEOUT_MS = 5000; // 5 second timeout for Polar API calls
const CUSTOMER_VALIDATION_CACHE_TTL_MS = 60000; // 60 second cache TTL
// Shorter than the verdict cache so recovery from a Polar outage is noticed quickly.
const POLAR_FAIL_OPEN_TTL_MS = 30000;
const POLAR_SANDBOX_URL = "https://sandbox-api.polar.sh";
const POLAR_PRODUCTION_URL = "https://api.polar.sh";

export interface SubscriptionAccessStatus {
  isActive: boolean;
  plan: "plus" | "pro" | "unlimited" | null;
  status: "active" | "canceled" | "past_due" | "none" | null;
  reason?:
    | "self_hosted"
    | "organization_not_found"
    | "polar_customer_invalid"
    | "polar_customer_missing"
    | "missing_plan"
    | "invalid_plan"
    | "canceled_in_grace"
    | "canceled_expired"
    | "past_due"
    | "active"
    | "inactive";
  subscriptionEndsAt?: Date | null;
}

export class SubscriptionAccessDeniedError extends Error {
  constructor(
    message: string,
    readonly reason:
      | "organization_not_found"
      | "polar_customer_missing"
      | "polar_customer_invalid"
      | "subscription_required",
  ) {
    super(message);
    this.name = "SubscriptionAccessDeniedError";
  }
}

// Fallback unlimited plan limits - extracted for maintainability
const FALLBACK_UNLIMITED_LIMITS = {
  id: "fallback-unlimited",
  plan: "unlimited" as const,
  maxMonitors: 999999,
  minCheckIntervalMinutes: 1,
  playwrightMinutesIncluded: 999999,
  k6VuMinutesIncluded: 999999,
  aiCreditsIncluded: 999999,
  sreInvestigationUnitsIncluded: "999999",
  defaultSpendingLimitCents: null,
  runningCapacity: 999,
  queuedCapacity: 9999,
  maxTeamMembers: 999,
  maxOrganizations: 999,
  maxProjects: 999,
  maxStatusPages: 999,
  maxStatusPageSubscribers: 999999,
  maxOnCallSchedules: null,
  maxEscalationPolicies: null,
  maxOnCallCalls: null,
  customDomains: true,
  // Same as the seeded unlimited plan row (scripts/db-seed.js), which retention cleanup uses.
  dataRetentionDays: 7, // Raw monitor data
  aggregatedDataRetentionDays: 90, // Aggregated metrics
  jobDataRetentionDays: 90, // Job runs
} as const;

// Blocked plan limits for deleted Polar customers
const BLOCKED_PLAN_LIMITS = {
  id: "blocked",
  plan: "unlimited" as const, // Show unlimited in UI but blocked in practice
  maxMonitors: 0,
  minCheckIntervalMinutes: 1,
  playwrightMinutesIncluded: 0,
  k6VuMinutesIncluded: 0,
  aiCreditsIncluded: 0,
  sreInvestigationUnitsIncluded: "0",
  defaultSpendingLimitCents: null,
  runningCapacity: 0,
  queuedCapacity: 0,
  maxTeamMembers: 0,
  maxOrganizations: 0,
  maxProjects: 0,
  maxStatusPages: 0,
  maxStatusPageSubscribers: 0,
  maxOnCallSchedules: 0,
  maxEscalationPolicies: 0,
  maxOnCallCalls: 0,
  customDomains: false,
  dataRetentionDays: 0,
  aggregatedDataRetentionDays: 0,
  jobDataRetentionDays: 0,
} as const;

export class SubscriptionService {
  /**
   * Cache for Polar customer validation results
   * Prevents excessive API calls to Polar while maintaining security
   */
  private validationCache = new Map<
    string,
    { valid: boolean; timestamp: number }
  >();

  /**
   * Expiry of a fail-open result (Polar unreachable), per cache key. Never a verdict: a later
   * lookup replaces it, and it is checked after the verdict cache so a cached 404 still wins.
   */
  private failOpenUntil = new Map<string, number>();

  /**
   * Counter for cache accesses - triggers cleanup periodically
   */
  private cacheAccessCount = 0;

  /**
   * Clear expired cache entries (called periodically)
   */
  private cleanExpiredCache(): void {
    const now = Date.now();
    for (const [key, value] of this.validationCache.entries()) {
      if (now - value.timestamp > CUSTOMER_VALIDATION_CACHE_TTL_MS) {
        this.validationCache.delete(key);
      }
    }
    for (const [key, until] of this.failOpenUntil.entries()) {
      if (until <= now) this.failOpenUntil.delete(key);
    }
  }

  /**
   * Get Polar API URL based on environment
   */
  private getPolarApiUrl(server: string): string {
    return server === "sandbox" ? POLAR_SANDBOX_URL : POLAR_PRODUCTION_URL;
  }

  /**
   * Validate if Polar customer exists in Polar's system
   * Returns false if customer doesn't exist (does NOT auto-clear)
   * Implements caching to prevent excessive API calls
   */
  private async validatePolarCustomer(
    organizationId: string,
    polarCustomerId: string,
  ): Promise<boolean> {
    if (!isPolarEnabled() || !polarCustomerId) {
      return true; // No validation needed if Polar disabled or no customer ID
    }

    // Check cache first
    const cacheKey = `${organizationId}:${polarCustomerId}`;
    const cached = this.validationCache.get(cacheKey);
    if (
      cached &&
      Date.now() - cached.timestamp < CUSTOMER_VALIDATION_CACHE_TTL_MS
    ) {
      return cached.valid;
    }
    // Polar failed moments ago: do not make every gated request wait for the timeout again.
    if ((this.failOpenUntil.get(cacheKey) ?? 0) > Date.now()) return true;
    const failOpen = () => {
      this.failOpenUntil.set(cacheKey, Date.now() + POLAR_FAIL_OPEN_TTL_MS);
      return true;
    };

    // Clean expired cache entries periodically (every 50 accesses or when size > 100)
    this.cacheAccessCount++;
    if (this.cacheAccessCount >= 50 || this.validationCache.size > 100) {
      this.cleanExpiredCache();
      this.cacheAccessCount = 0;
    }

    try {
      const config = getPolarConfig();
      if (!config) {
        console.warn("[SubscriptionService] Polar config not found");
        return false;
      }

      const polarUrl = this.getPolarApiUrl(config.server);

      // Create AbortController for timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        POLAR_API_TIMEOUT_MS,
      );

      try {
        const response = await fetch(
          `${polarUrl}/v1/customers/${polarCustomerId}`,
          {
            headers: {
              Authorization: `Bearer ${config.accessToken}`,
              "Content-Type": "application/json",
              "Polar-Version": POLAR_API_VERSION,
            },
            signal: controller.signal,
          },
        );

        let isValid = false;
        if (response.ok) {
          // Polar soft-deletes customers: a 200 with deleted_at set is as gone as a 404. An unreadable body stays fail-open.
          // The timeout stays armed until the body is read, so a stalled body cannot hang the request.
          const body = (await response.json().catch(() => null)) as { deleted_at?: unknown } | null;
          clearTimeout(timeoutId);
          isValid = !(typeof body?.deleted_at === "string" && body.deleted_at);
          if (!isValid) {
            console.warn(
              `[SubscriptionService] Polar customer deleted (org: ${organizationId.substring(0, 8)}...)`,
            );
          }
        } else if (response.status === 404) {
          clearTimeout(timeoutId);
          console.warn(
            `[SubscriptionService] Polar customer not found (org: ${organizationId.substring(0, 8)}...)`,
          );
          isValid = false;
        } else {
          clearTimeout(timeoutId);
          console.error(
            `[SubscriptionService] Polar API error: ${response.status} (org: ${organizationId.substring(0, 8)}...)`,
          );
          // Only a definitive 404 proves the customer is missing. Preserve
          // locally verified subscription access during provider/rate-limit
          // failures, and do not cache them as an invalid customer.
          return failOpen();
        }

        // Cache the result
        this.failOpenUntil.delete(cacheKey);
        this.validationCache.set(cacheKey, {
          valid: isValid,
          timestamp: Date.now(),
        });
        return isValid;
      } catch (fetchError) {
        clearTimeout(timeoutId);
        throw fetchError;
      }
    } catch (error) {
      // Handle timeout specifically - fail OPEN to avoid blocking legitimate users
      // during transient network issues. The subscription status in our DB is validated
      // separately, so a temporary inability to reach Polar shouldn't revoke access.
      if (error instanceof Error && error.name === "AbortError") {
        console.error(
          "[SubscriptionService] Polar API timeout - failing open to avoid blocking legitimate users",
        );
        return failOpen();
      } else {
        console.error(
          "[SubscriptionService] Error validating Polar customer:",
          error,
        );
      }
      // Fail open on unexpected errors to avoid blocking users due to Polar outages
      return failOpen();
    }
  }

  /**
   * Block API operations if Polar customer doesn't exist
   * Use this middleware to protect resource creation endpoints
   */
  async requireValidPolarCustomer(
    organizationId: string,
    options: { allowTrial?: boolean } = {},
  ): Promise<void> {
    if (!isPolarEnabled()) {
      return; // Self-hosted: no validation needed
    }

    // A trial organization has no Polar customer and is never billed.
    if (options.allowTrial !== false && (await getActiveTrial(organizationId))) {
      return;
    }

    const org = await db.query.organization.findFirst({
      where: eq(organization.id, organizationId),
    });

    if (!org) {
      throw new SubscriptionAccessDeniedError(
        "Organization not found",
        "organization_not_found",
      );
    }

    // If no Polar customer ID, user needs to subscribe
    if (!org.polarCustomerId) {
      throw new SubscriptionAccessDeniedError(
        "No Polar customer found. Please subscribe to a plan to continue.",
        "polar_customer_missing",
      );
    }

    // Validate customer exists in Polar
    const customerExists = await this.validatePolarCustomer(
      organizationId,
      org.polarCustomerId,
    );
    if (!customerExists) {
      throw new SubscriptionAccessDeniedError(
        "This organization's billing account was removed. Contact support at hello@supercheck.io to set up billing again.",
        "polar_customer_invalid",
      );
    }
  }

  /**
   * Check if organization requires an active subscription (cloud mode)
   * Returns false for self-hosted installations
   */
  requiresSubscription(): boolean {
    return isPolarEnabled(); // True in cloud mode, false in self-hosted
  }

  /**
   * Check if organization has an active paid subscription
   * Returns false if cloud mode and no subscription or customer doesn't exist in Polar
   *
   * IMPORTANT: This handles the canceled subscription grace period:
   * - status === "active": Always has access
   * - status === "canceled": Has access until subscriptionEndsAt date
   * - status === "past_due": Has access (payment will be retried)
   * - status === "none" or null plan: No access
   */
  async hasActiveSubscription(organizationId: string, database: Pick<typeof db, "query"> = db): Promise<boolean> {
    const access = await this.getSubscriptionAccessStatus(organizationId, database);
    return access.isActive;
  }

  /**
   * Get a normalized subscription access decision.
   * This is the single source of truth for UI guards and API enforcement.
   */
  async getSubscriptionAccessStatus(
    organizationId: string,
    database: Pick<typeof db, "query"> = db,
  ): Promise<SubscriptionAccessStatus> {
    if (!isPolarEnabled()) {
      return {
        isActive: true,
        plan: "unlimited",
        status: "active",
        reason: "self_hosted",
      };
    }

    const org = await database.query.organization.findFirst({
      where: eq(organization.id, organizationId),
    });

    if (!org) {
      return {
        isActive: false,
        plan: null,
        status: null,
        reason: "organization_not_found",
      };
    }

    if (!org.polarCustomerId) {
      return {
        isActive: false, plan: null, status: org.subscriptionStatus || "none",
        reason: "polar_customer_missing", subscriptionEndsAt: org.subscriptionEndsAt,
      };
    }

    if (org.polarCustomerId) {
      const customerExists = await this.validatePolarCustomer(
        organizationId,
        org.polarCustomerId,
      );
      if (!customerExists) {
        return {
          isActive: false,
          plan: null,
          status: org.subscriptionStatus || "none",
          reason: "polar_customer_invalid",
          subscriptionEndsAt: org.subscriptionEndsAt,
        };
      }
    }

    if (!org.subscriptionPlan) {
      return {
        isActive: false,
        plan: null,
        status: org.subscriptionStatus || "none",
        reason: "missing_plan",
        subscriptionEndsAt: org.subscriptionEndsAt,
      };
    }

    if (org.subscriptionPlan === "unlimited") {
      console.error(
        `[SubscriptionService] SECURITY: rejecting unlimited plan for org ${organizationId.substring(0, 8)}... in cloud mode`,
      );
      return {
        isActive: false,
        plan: null,
        status: org.subscriptionStatus || "none",
        reason: "invalid_plan",
        subscriptionEndsAt: org.subscriptionEndsAt,
      };
    }

    if (!["plus", "pro"].includes(org.subscriptionPlan)) {
      console.error(
        `[SubscriptionService] SECURITY: rejecting invalid plan ${org.subscriptionPlan} for org ${organizationId.substring(0, 8)}... in cloud mode`,
      );
      return {
        isActive: false,
        plan: null,
        status: org.subscriptionStatus || "none",
        reason: "invalid_plan",
        subscriptionEndsAt: org.subscriptionEndsAt,
      };
    }

    switch (org.subscriptionStatus) {
      case "active":
        return {
          isActive: true,
          plan: org.subscriptionPlan,
          status: "active",
          reason: "active",
          subscriptionEndsAt: org.subscriptionEndsAt,
        };

      case "canceled":
        if (org.subscriptionEndsAt) {
          const endsAt = new Date(org.subscriptionEndsAt);
          if (Date.now() < endsAt.getTime()) {
            return {
              isActive: true,
              plan: org.subscriptionPlan,
              status: "canceled",
              reason: "canceled_in_grace",
              subscriptionEndsAt: org.subscriptionEndsAt,
            };
          }
        } else {
          console.warn(
            `[SubscriptionService] Canceled subscription for org ${organizationId.substring(0, 8)}... has no end date`,
          );
        }

        return {
          isActive: false,
          plan: org.subscriptionPlan,
          status: "canceled",
          reason: "canceled_expired",
          subscriptionEndsAt: org.subscriptionEndsAt,
        };

      case "past_due":
        return {
          isActive: true,
          plan: org.subscriptionPlan,
          status: "past_due",
          reason: "past_due",
          subscriptionEndsAt: org.subscriptionEndsAt,
        };

      case "none":
      default:
        return {
          isActive: false,
          plan: org.subscriptionPlan,
          status: org.subscriptionStatus || "none",
          reason: "inactive",
          subscriptionEndsAt: org.subscriptionEndsAt,
        };
    }
  }

  /**
   * Get the subscription plan information for an organization
   * For cloud mode: returns actual plan or throws if no subscription (use getOrganizationPlanSafe for non-throwing version)
   * For self-hosted: always returns unlimited
   *
   * IMPORTANT: This handles canceled subscriptions with grace period
   */
  async getOrganizationPlan(organizationId: string) {
    const org = await db.query.organization.findFirst({
      where: eq(organization.id, organizationId),
    });

    if (!org) {
      throw new Error("Organization not found");
    }

    // Self-hosted mode: always unlimited
    if (!isPolarEnabled()) {
      return this.getPlanLimits("unlimited");
    }

    // SECURITY: Validate plan is legitimate for cloud mode FIRST
    // This catches tampered plans before checking subscription status
    if (org.subscriptionPlan === "unlimited") {
      console.error(
        `[SubscriptionService] SECURITY: Organization ${organizationId.substring(0, 8)}... has unlimited plan in cloud mode - possible database tampering`,
      );
      throw new Error(
        "Invalid subscription plan detected. Please contact support.",
      );
    }

    if (
      org.subscriptionPlan &&
      !["plus", "pro"].includes(org.subscriptionPlan)
    ) {
      console.error(
        `[SubscriptionService] SECURITY: Organization ${organizationId.substring(0, 8)}... has invalid plan ${org.subscriptionPlan} in cloud mode`,
      );
      throw new Error(
        `Invalid subscription plan: ${org.subscriptionPlan}. Only plus and pro plans are available.`,
      );
    }

    // Cloud mode: require subscription with valid access
    // This handles active, canceled (with grace period), and past_due
    const hasAccess = await this.hasActiveSubscription(organizationId);
    if (!org.subscriptionPlan || !hasAccess) {
      const trial = await getActiveTrial(organizationId);
      if (trial) return trialPlanLimits(trial);
      throw new Error(
        "No active subscription. Please subscribe to a plan to continue.",
      );
    }

    return this.getPlanLimits(org.subscriptionPlan);
  }

  /**
   * Get the subscription plan information for an organization (non-throwing version)
   * Returns blocked (zero) limits for a lapsed cloud organization, one with no
   * active subscription and no active trial, so the UI shows an ended state
   * Use this for billing/current endpoint to show usage even without subscription
   * Validates Polar customer existence but doesn't auto-clear
   */
  async getOrganizationPlanSafe(organizationId: string) {
    const org = await db.query.organization.findFirst({
      where: eq(organization.id, organizationId),
    });

    if (!org) {
      throw new Error("Organization not found");
    }

    // Self-hosted mode: always unlimited
    if (!isPolarEnabled()) {
      return this.getPlanLimits("unlimited");
    }

    // If we have a Polar customer ID, validate it exists
    if (org.polarCustomerId) {
      const customerExists = await this.validatePolarCustomer(
        organizationId,
        org.polarCustomerId,
      );
      if (!customerExists) {
        // Customer doesn't exist in Polar, return blocked state for UI
        return this.getPlanLimits("blocked");
      }
    }

    // Cloud mode: return actual plan if subscribed and has access
    // Handle canceled subscriptions with grace period
    if (org.subscriptionPlan) {
      // SECURITY: Validate plan is legitimate for cloud mode BEFORE checking access
      // This catches tampered unlimited/invalid plans even if hasActiveSubscription returns false
      if (org.subscriptionPlan === "unlimited") {
        console.error(
          `[SubscriptionService] SECURITY: Organization ${organizationId.substring(0, 8)}... has unlimited plan in cloud mode (getOrganizationPlanSafe) - possible database tampering`,
        );
        // Return blocked state instead of unlimited for security
        return this.getPlanLimits("blocked");
      }

      if (!["plus", "pro"].includes(org.subscriptionPlan)) {
        console.error(
          `[SubscriptionService] SECURITY: Organization ${organizationId.substring(0, 8)}... has invalid plan ${org.subscriptionPlan} in cloud mode (getOrganizationPlanSafe)`,
        );
        // Return blocked state for invalid plans
        return this.getPlanLimits("blocked");
      }

      const hasAccess = await this.hasActiveSubscription(organizationId);

      if (hasAccess) {
        return this.getPlanLimits(org.subscriptionPlan);
      }
    }

    const trial = await getActiveTrial(organizationId);
    if (trial) return trialPlanLimits(trial);

    // Lapsed: no paid access and no trial, so there are no allowances to show.
    return this.getPlanLimits("blocked");
  }

  /**
   * Get plan limit configuration for a specific plan
   * Falls back to unlimited if plan not found
   * Special handling for "blocked" plan when Polar customer doesn't exist
   */
  async getPlanLimits(
    plan: SubscriptionPlan | "blocked",
  ): Promise<typeof planLimits.$inferSelect> {
    // Handle special "blocked" plan for deleted Polar customers
    if (plan === "blocked") {
      return {
        ...BLOCKED_PLAN_LIMITS,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }

    const limits = await db.query.planLimits.findFirst({
      where: eq(planLimits.plan, plan as SubscriptionPlan),
    });

    if (!limits) {
      if (isPolarEnabled()) {
        // Cloud mode: NEVER fall back to unlimited - this is a critical error
        console.error(
          `CRITICAL: Plan limits not found for plan: ${plan} in cloud mode. Database may not be seeded.`,
        );
        throw new Error(
          `Plan limits not found for plan: ${plan}. Please contact support or ensure database is properly seeded.`,
        );
      } else {
        // Self-hosted mode: fall back to unlimited (expected behavior)
        console.warn(
          `Plan limits not found for plan: ${plan} in self-hosted mode, falling back to unlimited`,
        );
        // Fallback to extracted constants to prevent infinite recursion
        return {
          ...FALLBACK_UNLIMITED_LIMITS,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }
    }

    return limits;
  }

  /**
   * Update subscription information for an organization
   * Used by webhook handlers when subscription changes
   * SECURITY: Validates that unlimited plans are only set in self-hosted mode
   */
  async updateSubscription(
    organizationId: string,
    data: {
      subscriptionPlan?: SubscriptionPlan | null;
      subscriptionStatus?: "active" | "canceled" | "past_due" | "none";
      subscriptionId?: string;
      polarCustomerId?: string;
      memberUnits?: number | null;
      // Polar subscription billing period dates
      subscriptionStartedAt?: Date | null;
      subscriptionEndsAt?: Date | null;
    },
    database: Pick<typeof db, "update"> = db,
  ) {
    // SECURITY: Block unlimited plans in cloud mode
    if (isPolarEnabled() && data.subscriptionPlan === "unlimited") {
      console.error(
        `[SubscriptionService] SECURITY: Attempted to set unlimited plan in cloud mode for org ${organizationId.substring(0, 8)}...`,
      );
      throw new Error("Unlimited plan is only available in self-hosted mode");
    }

    // SECURITY: Only allow plus/pro plans in cloud mode
    if (
      isPolarEnabled() &&
      data.subscriptionPlan &&
      !["plus", "pro"].includes(data.subscriptionPlan)
    ) {
      console.error(
        `[SubscriptionService] SECURITY: Invalid plan ${data.subscriptionPlan} attempted in cloud mode for org ${organizationId.substring(0, 8)}...`,
      );
      throw new Error(
        `Invalid plan ${data.subscriptionPlan}. Only plus and pro plans are available in cloud mode.`,
      );
    }

    if (data.subscriptionPlan === "plus" || data.subscriptionPlan === "pro") {
      await this.forgetUsageAlertsOfOtherPlan(organizationId, data.subscriptionPlan, database);
    }

    await database
      .update(organization)
      .set({
        ...data,
      })
      .where(eq(organization.id, organizationId));

    // Paid seats can drop below members already in use; nothing is removed, but new seats stay blocked. A null on an
    // active Pro subscription means only the included members; ended subscriptions also clear seats to null, so skip those.
    const activePro = data.subscriptionPlan === "pro" && (data.subscriptionStatus === "active" || data.subscriptionStatus === "past_due");
    if (data.memberUnits || (data.memberUnits === null && activePro)) {
      // Diagnostic only, so not awaited: it must neither hold the caller's transaction open waiting for a second
      // pooled connection nor fail the update. The Pro plan row is authoritative for the included members.
      const memberUnits = data.memberUnits;
      void Promise.all([countSeatsInUse(db, organizationId), this.getPlanLimits("pro")])
        .then(([inUse, plan]) => {
          const paid = effectiveMemberLimit(plan, memberUnits);
          if (inUse > paid) {
            // UUIDv7 prefixes are timestamp bits; the suffix identifies the organization.
            console.warn(`[SubscriptionService] Org ...${organizationId.slice(-8)} uses ${inUse} seats but pays for ${paid}`);
          }
        })
        .catch(() => undefined);
    }
  }

  /**
   * A switch between Plus and Pro keeps the period and its usage but changes the allowances, so the usage alerts already
   * sent say nothing about the new ones. Spending alerts (negative keys) are remembered per cap and stay.
   * Call before the new plan is stored: the stored plan tells whether this is a switch.
   */
  private async forgetUsageAlertsOfOtherPlan(
    organizationId: string,
    plan: "plus" | "pro",
    database: Pick<typeof db, "update">,
  ) {
    await database
      .update(billingSettings)
      .set({
        notificationsSentThisPeriod: sql`(SELECT COALESCE(jsonb_agg(key), '[]'::jsonb) FROM jsonb_array_elements(${billingSettings.notificationsSentThisPeriod}) AS key WHERE key::int < 0)`,
        // Makes the next scan check this organization even when it has no new usage.
        updatedAt: new Date(),
      })
      .where(and(
        eq(billingSettings.organizationId, organizationId),
        sql`jsonb_typeof(${billingSettings.notificationsSentThisPeriod}) = 'array'`,
        sql`EXISTS (SELECT 1 FROM ${organization} WHERE ${organization.id} = ${organizationId} AND ${organization.subscriptionPlan} IN ('plus', 'pro') AND ${organization.subscriptionPlan} <> ${plan})`,
      ));
  }

  /**
   * Track Playwright execution minutes for an organization
   * Increments the usage counter for the current billing period
   */
  async trackPlaywrightUsage(organizationId: string, minutes: number) {
    if (!isPolarEnabled()) {
      // Don't track for self-hosted
      return;
    }

    await db
      .update(organization)
      .set({
        playwrightMinutesUsed: sql`COALESCE(${organization.playwrightMinutesUsed}, 0) + ${minutes}`,
      })
      .where(eq(organization.id, organizationId));
  }

  /**
   * Track K6 VU minutes for an organization
   * Increments the usage counter for the current billing period
   */
  async trackK6Usage(organizationId: string, vuMinutes: number) {
    if (!isPolarEnabled()) {
      // Don't track for self-hosted
      return;
    }

    await db
      .update(organization)
      .set({
        k6VuMinutesUsed: sql`COALESCE(${organization.k6VuMinutesUsed}, 0) + ${vuMinutes}`,
      })
      .where(eq(organization.id, organizationId));
  }

  /**
   * Track AI credit usage for an organization
   * Each AI fix or AI create action consumes 1 credit
   */
  async trackAIUsage(organizationId: string, credits: number = 1) {
    if (!isPolarEnabled()) {
      // Don't track for self-hosted
      return;
    }

    await db
      .update(organization)
      .set({
        aiCreditsUsed: sql`COALESCE(${organization.aiCreditsUsed}, 0) + ${credits}`,
      })
      .where(eq(organization.id, organizationId));
  }

  /**
   * Get current usage for an organization
   * Returns usage counters and plan limits
   */
  async getUsage(organizationId: string) {
    const org = await db.query.organization.findFirst({
      where: eq(organization.id, organizationId),
    });

    if (!org) {
      throw new Error("Organization not found");
    }

    const plan = await this.getOrganizationPlan(organizationId);

    return {
      playwrightMinutes: {
        used: org.playwrightMinutesUsed || 0,
        included: plan.playwrightMinutesIncluded,
        overage: Math.max(
          0,
          (org.playwrightMinutesUsed || 0) - plan.playwrightMinutesIncluded,
        ),
      },
      k6VuMinutes: {
        used: org.k6VuMinutesUsed || 0,
        included: plan.k6VuMinutesIncluded,
        overage: Math.max(
          0,
          (org.k6VuMinutesUsed || 0) - plan.k6VuMinutesIncluded,
        ),
      },
      aiCredits: {
        used: org.aiCreditsUsed || 0,
        included: plan.aiCreditsIncluded,
        overage: Math.max(0, (org.aiCreditsUsed || 0) - plan.aiCreditsIncluded),
      },
      sreInvestigations: {
        used: Number(org.sreInvestigationUnitsUsed || 0),
        included: Number(plan.sreInvestigationUnitsIncluded || 0),
        overage: Math.max(
          0,
          Number(org.sreInvestigationUnitsUsed || 0) -
            Number(plan.sreInvestigationUnitsIncluded || 0),
        ),
      },
      periodStart: org.usagePeriodStart,
      periodEnd: org.usagePeriodEnd,
    };
  }

  /**
   * Get current usage for an organization (non-throwing version)
   * Uses safe plan lookup for unsubscribed users
   */
  async getUsageSafe(organizationId: string) {
    const org = await db.query.organization.findFirst({
      where: eq(organization.id, organizationId),
    });

    if (!org) {
      throw new Error("Organization not found");
    }

    const plan = await this.getOrganizationPlanSafe(organizationId);

    // A trial's browser time and investigations are metered by the trial itself,
    // not by the billing counters, so report those for the usage display.
    const trial = plan.id === "trial" ? await getActiveTrial(organizationId) : undefined;
    const trialUsage = trial ? await getTrialUsage(organizationId, trial) : undefined;
    if (trialUsage) {
      return {
        playwrightMinutes: {
          used: trialUsage.playwrightMinutesUsed,
          included: plan.playwrightMinutesIncluded,
          overage: 0,
        },
        // Load testing is metered in virtual-user milliseconds; show it as virtual-user minutes.
        k6VuMinutes: {
          used: Math.ceil(trial!.k6UsedVuMs / 60_000),
          included: Math.floor(trial!.k6BudgetVuMs / 60_000),
          overage: 0,
        },
        aiCredits: {
          used: org.aiCreditsUsed || 0,
          included: plan.aiCreditsIncluded,
          overage: 0,
        },
        sreInvestigations: {
          used: trialUsage.sreInvestigationsUsed,
          included: Number(plan.sreInvestigationUnitsIncluded || 0),
          overage: 0,
        },
      };
    }

    return {
      playwrightMinutes: {
        used: org.playwrightMinutesUsed || 0,
        included: plan.playwrightMinutesIncluded,
        overage: Math.max(
          0,
          (org.playwrightMinutesUsed || 0) - plan.playwrightMinutesIncluded,
        ),
      },
      k6VuMinutes: {
        used: org.k6VuMinutesUsed || 0,
        included: plan.k6VuMinutesIncluded,
        overage: Math.max(
          0,
          (org.k6VuMinutesUsed || 0) - plan.k6VuMinutesIncluded,
        ),
      },
      aiCredits: {
        used: org.aiCreditsUsed || 0,
        included: plan.aiCreditsIncluded,
        overage: Math.max(0, (org.aiCreditsUsed || 0) - plan.aiCreditsIncluded),
      },
      sreInvestigations: {
        used: Number(org.sreInvestigationUnitsUsed || 0),
        included: Number(plan.sreInvestigationUnitsIncluded || 0),
        overage: Math.max(
          0,
          Number(org.sreInvestigationUnitsUsed || 0) -
            Number(plan.sreInvestigationUnitsIncluded || 0),
        ),
      },
      periodStart: org.usagePeriodStart,
      periodEnd: org.usagePeriodEnd,
    };
  }

  /**
   * Reset usage counters for a new billing period
   * Called when subscription renews or manually for testing
   * @deprecated Use resetUsageCountersWithDates instead for proper Polar billing
   */
  async resetUsageCounters(organizationId: string) {
    // Fetch organization to get subscription dates
    const org = await db.query.organization.findFirst({
      where: eq(organization.id, organizationId),
    });

    if (org?.subscriptionStartedAt && org?.subscriptionEndsAt) {
      // Use existing Polar subscription dates
      await this.resetUsageCountersWithDates(
        organizationId,
        org.subscriptionStartedAt,
        org.subscriptionEndsAt,
      );
    } else {
      // Fallback: calculate 30-day period from now (for testing or self-hosted)
      const now = new Date();
      const thirtyDaysLater = new Date(now);
      thirtyDaysLater.setDate(thirtyDaysLater.getDate() + 30);

      await db
        .update(organization)
        .set({
          playwrightMinutesUsed: 0,
          k6VuMinutesUsed: 0,
          aiCreditsUsed: 0,
          sreInvestigationUnitsUsed: "0",
          usagePeriodStart: now,
          usagePeriodEnd: thirtyDaysLater,
        })
        .where(eq(organization.id, organizationId));
    }
  }

  /**
   * Reset usage counters using Polar's subscription dates
   * This ensures billing period matches the actual subscription cycle
   * @param organizationId - Organization to reset
   * @param startsAt - Subscription period start from Polar (or null to use now)
   * @param endsAt - Subscription period end from Polar (or null to calculate 30 days)
   */
  async resetUsageCountersWithDates(
    organizationId: string,
    startsAt: Date | null,
    endsAt: Date | null,
    database: Pick<typeof db, "update"> = db,
    // For events that are not timestamp-ordered (order.paid): keep the stored end while that window still runs past
    // the new start, so an old invoice never overrides a newer subscription update. Use the invoice end only to open
    // the next period after the stored window has ended.
    keepStoredEnd = false,
  ) {
    const now = new Date();
    // An inverted provider period would zero the counters and leave a window that ended before it started.
    if (endsAt && endsAt <= (startsAt ?? now)) return false;

    // Use Polar dates if available, otherwise calculate defaults
    const periodStart = startsAt || now;

    // If no end date from Polar, calculate 30 days from start (monthly billing)
    let periodEnd: Date;
    if (endsAt) {
      periodEnd = endsAt;
    } else {
      periodEnd = new Date(periodStart);
      periodEnd.setDate(periodEnd.getDate() + 30);
    }

    const newEnd = keepStoredEnd
      ? sql`CASE WHEN ${organization.usagePeriodEnd} > ${periodStart.toISOString()}::timestamptz THEN ${organization.usagePeriodEnd} ELSE ${periodEnd.toISOString()}::timestamptz END`
      : periodEnd;
    // PostgreSQL rechecks this predicate after waiting for a concurrent writer. Duplicate/older periods must never
    // erase newly consumed usage. Missing provider dates may initialize usage, but cannot renew it.
    const newerPeriod = startsAt
      ? or(isNull(organization.usagePeriodStart), lt(organization.usagePeriodStart, periodStart))
      : isNull(organization.usagePeriodStart);
    // Parked usage is never sent, so it is not billed and does not count.
    const notParked = or(eq(usageEvents.syncedToPolar, true), isNull(usageEvents.syncError),
      notInArray(usageEvents.syncError, [CLOSED_USAGE_PERIOD_ERROR, REJECTED_USAGE_EVENT_ERROR]));
    if (startsAt) {
      // Polar bills usage in the window open when it receives it. Usage recorded at or after the new start but stamped
      // with an older window (a plan change restarts the meter mid-cycle, or a renewal's webhook came late) is billed in
      // the new window, sent or not, so it moves there and is counted below; a sender then finds it already in the
      // current window and sends it without counting it again. That includes usage recorded while past due after the old
      // period ended: Polar bills it in the recovered period, so that period's counters show it (SC-570).
      await database
        .update(usageEvents)
        .set({
          billingPeriodStart: periodStart,
          billingPeriodEnd: keepStoredEnd
            ? sql`(SELECT ${newEnd} FROM ${organization} WHERE ${organization.id} = ${organizationId})`
            : periodEnd,
        })
        .where(and(
          eq(usageEvents.organizationId, organizationId),
          lt(usageEvents.billingPeriodStart, periodStart),
          gte(usageEvents.createdAt, periodStart),
          notParked,
          sql`EXISTS (SELECT 1 FROM ${organization} WHERE ${organization.id} = ${organizationId} AND ${newerPeriod})`,
        ));
    }
    // Before the reset nothing else is stamped with the new start, so this is exactly the usage moved above.
    const used = (...types: string[]) => startsAt
      ? sql`(SELECT COALESCE(SUM(${usageEvents.units}), 0) FROM ${usageEvents} WHERE ${usageEvents.organizationId} = ${organizationId}
          AND ${usageEvents.billingPeriodStart} = ${periodStart.toISOString()}::timestamptz
          AND ${notParked} AND ${usageEvents.eventType} IN (${sql.join(types.map((type) => sql`${type}`), sql`, `)}))`
      : sql`0`;

    const reset = await database
      .update(organization)
      .set({
        playwrightMinutesUsed: used("playwright_execution", "monitor_execution"),
        k6VuMinutesUsed: used("k6_execution"),
        aiCreditsUsed: used("ai_usage"),
        sreInvestigationUnitsUsed: used("sre_investigation"),
        usagePeriodStart: periodStart,
        usagePeriodEnd: newEnd,
        // Lifecycle handlers own subscription dates; a paid invoice must not
        // extend canceled access or overwrite a newer subscription snapshot.
      })
      .where(and(eq(organization.id, organizationId), newerPeriod))
      .returning({ id: organization.id });

    return reset.length > 0;
  }

  /**
   * Apply Polar's billing period to the usage window. Returns true when the counters were reset.
   * Past due: Polar pauses the meter cycle until the renewal is paid, so the counters and start are
   * kept and only the end moves, keeping usage recorded meanwhile counted and syncable. Recovery
   * then resets once, because the kept start is older than the paid period's start.
   * A billing-date move (same start, later end) also moves only the end; the end never moves back for the same start.
   */
  async applyUsagePeriod(
    organizationId: string,
    startsAt: Date | null,
    endsAt: Date | null,
    pastDue: boolean,
    database: Pick<typeof db, "update"> = db,
  ) {
    // Without a start date the reset only initializes an unset window, so it is safe while past due too.
    if ((!pastDue || !startsAt) && (await this.resetUsageCountersWithDates(organizationId, startsAt, endsAt, database))) {
      return true;
    }
    if (!startsAt || !endsAt || endsAt <= startsAt) return false;
    await database
      .update(organization)
      .set({
        usagePeriodStart: sql`COALESCE(${organization.usagePeriodStart}, ${startsAt.toISOString()}::timestamptz)`,
        // For the same start the end only moves forward: an older end (an unordered event, a stale snapshot) must not close the window early.
        usagePeriodEnd: sql`CASE WHEN ${organization.usagePeriodStart} = ${startsAt.toISOString()}::timestamptz AND ${organization.usagePeriodEnd} > ${endsAt.toISOString()}::timestamptz THEN ${organization.usagePeriodEnd} ELSE ${endsAt.toISOString()}::timestamptz END`,
      })
      .where(
        and(
          eq(organization.id, organizationId),
          // Never move the window of a newer period back to an older one.
          or(isNull(organization.usagePeriodStart), lte(organization.usagePeriodStart, startsAt)),
        ),
      );
    return false;
  }

  /**
   * Get effective plan for enforcement (with better error messaging)
   * Throws descriptive error for unsubscribed cloud users
   */
  async getEffectivePlan(organizationId: string) {
    try {
      return await this.getOrganizationPlan(organizationId);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("No active subscription")
      ) {
        throw new Error(
          "Subscription required. Please upgrade to Plus or Pro to create resources.",
        );
      }
      throw error;
    }
  }

  /**
   * Block execution if subscription is required but missing
   * Used in API routes before creating resources
   */
  async blockUntilSubscribed(
    organizationId: string,
    /** `database`: the caller's transaction, when it holds locks: a second connection could wait for ever. */
    options: { allowTrial?: boolean; database?: Pick<typeof db, "query"> } = {},
  ): Promise<void> {
    if (!isPolarEnabled()) {
      return; // Self-hosted: no blocking
    }

    const hasSubscription = await this.hasActiveSubscription(organizationId, options.database);
    if (!hasSubscription && options.allowTrial !== false && (await getActiveTrial(organizationId, options.database))) {
      return;
    }
    if (!hasSubscription) {
      throw new SubscriptionAccessDeniedError(
        "Active subscription required. Visit /billing to subscribe to Plus or Pro.",
        "subscription_required",
      );
    }
  }
}

// Export singleton instance
export const subscriptionService = new SubscriptionService();
