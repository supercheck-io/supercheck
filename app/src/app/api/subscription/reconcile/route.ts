import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { billingRateLimitResponse } from "@/lib/billing/billing-rate-limit";
import { isOrgPendingDeletion, pendingDeletionResponse } from "@/lib/deletion/org-state";
import { isPolarEnabled } from "@/lib/feature-flags";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { POLAR_CUSTOMER_REMOVED, reconcilePolarSubscription, reconciliationErrorReason } from "@/lib/services/subscription-reconciliation";
import { readJsonBody } from "@/lib/http/read-capped-json";

/**
 * POST /api/subscription/reconcile
 * Asks the billing provider for this organization's subscription now, so a paid checkout whose webhook was
 * lost is confirmed on retry instead of after the scheduled pass. Read-only at the provider.
 */
export async function POST(request: NextRequest) {
  const originError = requireSameOriginRequest(request);
  if (originError) return originError;
  try {
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    if (isCliAuth) return NextResponse.json({ error: "Requires an interactive browser session" }, { status: 403 });
    if (!organizationId) return NextResponse.json({ error: "No active organization found" }, { status: 400 });
    let body: unknown = {};
    if (request.headers.get("content-type")?.includes("application/json")) {
      const read = await readJsonBody(request);
      if (read instanceof NextResponse) return read;
      body = read.body;
    }
    const parsed = z.object({ organizationId: z.string().uuid().optional() }).strict().safeParse(body);
    if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    if (parsed.data.organizationId && parsed.data.organizationId !== organizationId) {
      return NextResponse.json({ error: "Selected organization changed. Refresh and try again." }, { status: 409 });
    }
    if (await getUserOrgRole(userId, organizationId) !== Role.ORG_OWNER) {
      return NextResponse.json({ error: "Only the organization owner can confirm the subscription" }, { status: 403 });
    }
    // Deletion already cancelled the plan; nothing to confirm for an organization being deleted.
    if (await isOrgPendingDeletion(organizationId, { fresh: true })) return pendingDeletionResponse();
    const limited = await billingRateLimitResponse(userId, "reconcile");
    if (limited) return limited;
    if (!isPolarEnabled()) return NextResponse.json({ reconciled: false });
    try {
      return NextResponse.json({ reconciled: await reconcilePolarSubscription(organizationId, { failIfCustomerRemoved: true }) });
    } catch (error) {
      // Same answer as checkout and the portal: retrying cannot help, only support can link a new customer.
      if (error instanceof Error && error.message === POLAR_CUSTOMER_REMOVED) {
        return NextResponse.json(
          { error: "This organization's billing account was removed. Contact support at hello@supercheck.io to set up billing again.", code: "billing_customer_removed" },
          { status: 409 },
        );
      }
      console.error(`[Billing] Subscription reconcile failed: ${reconciliationErrorReason(error)}`);
      return NextResponse.json({ error: "Could not confirm the subscription with the billing provider" }, { status: 502 });
    }
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "Authentication required" }, { status: authErrorStatus(error) });
    }
    console.error("[Billing] Subscription reconcile request failed", error instanceof Error ? error.name : "unknown error");
    return NextResponse.json({ error: "Failed to confirm the subscription" }, { status: 500 });
  }
}
