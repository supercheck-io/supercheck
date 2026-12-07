import { NextResponse } from "next/server";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { getUserOrgRole, getImpersonationState } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { billingSettingsService } from "@/lib/services/billing-settings.service";
import { auditBillingSettingsChange } from "@/lib/audit-log";
import { z } from "zod";
import { NextRequest } from "next/server";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { BillingSettingsValidationError } from "@/lib/billing-errors";

import { isOrgPendingDeletion, pendingDeletionResponse, permissionDeniedResponse } from "@/lib/deletion/org-state";
import { readJsonBody } from "@/lib/http/read-capped-json";
/**
 * GET /api/billing/settings
 * Get billing settings for the active organization
 */
export async function GET() {
  try {
    // Reading stays available while the organization is pending deletion; only changes are blocked (the PUT below).
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }

    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization found" },
        { status: 400 },
      );
    }

    // Only org admins/owners can view billing settings
    const orgRole = await getUserOrgRole(userId, organizationId);
    const isOrgAdmin = orgRole === Role.ORG_ADMIN || orgRole === Role.ORG_OWNER;
    if (!isOrgAdmin) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    const [settings, effectiveSpendingLimit] = await Promise.all([
      billingSettingsService.getSettings(organizationId),
      billingSettingsService.getEffectiveSpendingLimit(organizationId),
    ]);

    return NextResponse.json({ ...settings, effectiveSpendingLimit });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        {
          error:
            error instanceof Error ? error.message : "Authentication required",
        },
        { status: authErrorStatus(error) },
      );
    }
    console.error("Error fetching billing settings:", error);
    return NextResponse.json(
      { error: "Failed to fetch billing settings" },
      { status: 500 },
    );
  }
}

const MAX_NOTIFICATION_EMAILS = 10;

// Validation schema for billing settings update
const updateSettingsSchema = z.object({
  organizationId: z.string().guid().optional(),
  monthlySpendingLimitDollars: z
    .number()
    .finite()
    .min(0)
    .max(21474836.47)
    .multipleOf(0.01)
    .nullable()
    .optional(),
  enableSpendingLimit: z.boolean().optional(),
  hardStopOnLimit: z.boolean().optional(),
  // Drop the owner's cap and follow the plan default again; cannot be combined with cap fields.
  resetSpendingLimitToPlanDefault: z.literal(true).optional(),
  notifyAt50Percent: z.boolean().optional(),
  notifyAt80Percent: z.boolean().optional(),
  notifyAt90Percent: z.boolean().optional(),
  notifyAt100Percent: z.boolean().optional(),
  // Org admins already receive alerts; extra recipients are bounded so a
  // settings change cannot fan billing email out to arbitrary lists.
  notificationEmails: z
    .array(z.string().trim().toLowerCase().email().max(254))
    .max(MAX_NOTIFICATION_EMAILS)
    .transform((emails) => Array.from(new Set(emails)))
    .optional(),
}).strict();

/**
 * PATCH /api/billing/settings
 * Update billing settings for the active organization
 */
export async function PATCH(request: NextRequest) {
  const originError = requireSameOriginRequest(request);
  if (originError) return originError;

  try {
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    if (await isOrgPendingDeletion(organizationId, { fresh: true })) return pendingDeletionResponse();
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }

    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization found" },
        { status: 400 },
      );
    }

    // Only org admins/owners can modify billing settings
    const orgRole = await getUserOrgRole(userId, organizationId);
    const isOrgAdmin = orgRole === Role.ORG_ADMIN || orgRole === Role.ORG_OWNER;
    if (!isOrgAdmin) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions");
    }
    const impersonation = await getImpersonationState();
    if (impersonation === "unknown") {
      return NextResponse.json(
        { error: "Could not verify your session. Please try again." },
        { status: 503 },
      );
    }
    if (impersonation === "impersonated") {
      return NextResponse.json(
        { error: "Billing settings cannot be changed while impersonating a user" },
        { status: 403 },
      );
    }

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    const validation = updateSettingsSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: validation.error.issues },
        { status: 400 },
      );
    }

    const data = validation.data;
    if (data.organizationId && data.organizationId !== organizationId) {
      return NextResponse.json(
        { error: "Selected organization changed. Refresh before saving billing controls." },
        { status: 409 },
      );
    }

    // Spending caps change what the organization can be billed, so only the owner may edit them (admins keep alerts).
    const changesCap = data.monthlySpendingLimitDollars !== undefined || data.enableSpendingLimit !== undefined ||
      data.hardStopOnLimit !== undefined || data.resetSpendingLimitToPlanDefault !== undefined;
    if (changesCap && orgRole !== Role.ORG_OWNER) {
      return await permissionDeniedResponse(organizationId, "Only the organization owner can change spending limits");
    }

    const reset = data.resetSpendingLimitToPlanDefault === true;
    if (reset && (data.monthlySpendingLimitDollars !== undefined ||
      data.enableSpendingLimit !== undefined || data.hardStopOnLimit !== undefined)) {
      return NextResponse.json(
        { error: "Resetting to the plan default cannot be combined with spending limit changes" },
        { status: 400 },
      );
    }

    // Get current settings for audit logging
    const previousSettings =
      await billingSettingsService.getSettings(organizationId);

    const effectiveLimitDollars =
      data.monthlySpendingLimitDollars !== undefined
        ? data.monthlySpendingLimitDollars
        : previousSettings.monthlySpendingLimitDollars;
    const effectiveLimitEnabled =
      data.enableSpendingLimit !== undefined
        ? data.enableSpendingLimit
        : previousSettings.enableSpendingLimit;

    // Leaving the plan default without an amount takes the plan's amount (filled by the service).
    const amountFromPlan = previousSettings.spendingLimitSource !== "custom" &&
      data.monthlySpendingLimitDollars === undefined;
    if (
      !reset &&
      !amountFromPlan &&
      effectiveLimitEnabled &&
      (effectiveLimitDollars === null || effectiveLimitDollars <= 0)
    ) {
      return NextResponse.json(
        {
          error:
            "A positive monthly spending limit is required when spending limits are enabled",
        },
        { status: 400 },
      );
    }

    // Convert dollars to cents if provided
    const updates: Parameters<typeof billingSettingsService.updateSettings>[1] =
      {};

    if (data.monthlySpendingLimitDollars !== undefined) {
      updates.monthlySpendingLimitCents =
        data.monthlySpendingLimitDollars !== null
          ? Math.round(data.monthlySpendingLimitDollars * 100)
          : null;
    }

    if (data.enableSpendingLimit !== undefined) {
      updates.enableSpendingLimit = data.enableSpendingLimit;
    }

    if (data.hardStopOnLimit !== undefined) {
      updates.hardStopOnLimit = data.hardStopOnLimit;
    }

    if (reset) updates.spendingLimitSource = "plan_default";

    if (data.notifyAt50Percent !== undefined) {
      updates.notifyAt50Percent = data.notifyAt50Percent;
    }

    if (data.notifyAt80Percent !== undefined) {
      updates.notifyAt80Percent = data.notifyAt80Percent;
    }

    if (data.notifyAt90Percent !== undefined) {
      updates.notifyAt90Percent = data.notifyAt90Percent;
    }

    if (data.notifyAt100Percent !== undefined) {
      updates.notifyAt100Percent = data.notifyAt100Percent;
    }

    if (data.notificationEmails !== undefined) {
      updates.notificationEmails = data.notificationEmails;
    }

    const settings = await billingSettingsService.updateSettings(
      organizationId,
      updates,
    );

    // Audit log the billing settings change (non-blocking)
    auditBillingSettingsChange(
      organizationId,
      userId,
      previousSettings as unknown as Record<string, unknown>,
      settings as unknown as Record<string, unknown>,
    ).catch((err) =>
      console.error("[Audit] Failed to log billing settings change:", err),
    );

    const effectiveSpendingLimit = await billingSettingsService.getEffectiveSpendingLimit(organizationId);
    return NextResponse.json({ ...settings, effectiveSpendingLimit });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        {
          error:
            error instanceof Error ? error.message : "Authentication required",
        },
        { status: authErrorStatus(error) },
      );
    }
    if (error instanceof BillingSettingsValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error updating billing settings:", error);
    return NextResponse.json(
      { error: "Failed to update billing settings" },
      { status: 500 },
    );
  }
}
