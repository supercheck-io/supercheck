import { NextRequest, NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { sreBillingErrorMessage } from "@/lib/sre/billing-error-messages";
import { checkSreIncidentUpdateRateLimit } from "@/lib/sre/sre-rate-limiter";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
/**
 * Call after authentication and RBAC, before starting billable SRE work. A free trial counts its own
 * investigations, so work that is not counted against that allowance (chat, evidence briefs) passes
 * `allowTrial: false` and needs a plan.
 */
export async function requireSreSubscription(
  organizationId: string,
  options: { allowTrial?: boolean } = {},
): Promise<NextResponse | null> {
  try {
    await subscriptionService.blockUntilSubscribed(organizationId, options);
    await subscriptionService.requireValidPolarCustomer(organizationId, options);
    return null;
  } catch (error) {
    if (error instanceof SubscriptionAccessDeniedError) {
      return NextResponse.json({ error: sreBillingErrorMessage(error.reason), code: error.reason }, { status: 402 });
    }
    return NextResponse.json(
      { error: "Unable to verify SRE subscription. Please try again shortly." },
      { status: 503 },
    );
  }
}

type SreApiPermission = {
  resource: Parameters<typeof checkPermissionWithContext>[0];
  action: string;
};

type SreApiAuthResult =
  | {
      success: true;
      context: Awaited<ReturnType<typeof requireAuthContext>>;
    }
  | {
      success: false;
      response: NextResponse;
    };

/** Names the real reason (expired token, no access to the project, project changed); anything else stays generic. */
export function sreAuthErrorResponse(error: unknown, fallback = "Unable to authorize SRE API request") {
  return isAuthError(error) ? authErrorResponse(error) : NextResponse.json({ error: fallback }, { status: 500 });
}

export function requireSreSameOriginRequest(request: NextRequest) {
  // Non-browser API clients may omit both headers. Browser cross-site POSTs send
  // Origin in modern engines, so reject only explicit mismatches here.
  return requireSameOriginRequest(request, {
    allowMissing: true,
    errorMessage: "Cross-origin SRE API requests are not allowed",
  });
}

export async function requireSreApiPermissions(
  permissions: SreApiPermission[],
): Promise<SreApiAuthResult> {
  let context: Awaited<ReturnType<typeof requireAuthContext>>;
  try {
    context = await requireAuthContext();
  } catch (error) {
    return { success: false, response: sreAuthErrorResponse(error) };
  }

  const deniedPermission = permissions.find(
    (permission) =>
      !checkPermissionWithContext(permission.resource, permission.action, {
        userId: context.userId,
        organizationId: context.organizationId,
        orgPendingDeletion: context.orgPendingDeletion,
        project: context.project,
      }),
  );

  if (deniedPermission) {
    return {
      success: false,
      response: await permissionDeniedResponse(context.organizationId, "Insufficient permissions for SRE API request"),
    };
  }

  return { success: true, context };
}

/** 429 when the caller is writing to one incident too fast; null when allowed (including when Redis is down). */
export async function requireSreIncidentUpdateRateLimit(
  userId: string,
  incidentId: string,
): Promise<NextResponse | null> {
  const limit = await checkSreIncidentUpdateRateLimit(userId, incidentId);
  if (limit.allowed) return null;
  const retryAfter = limit.resetTime ? Math.max(1, Math.ceil((limit.resetTime - Date.now()) / 1000)) : 60;
  return NextResponse.json(
    { error: "Too many incident updates. Try again shortly." },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  );
}
