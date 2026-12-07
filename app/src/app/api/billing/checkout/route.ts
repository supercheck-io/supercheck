import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { organization } from "@/db/schema";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import {
  getPolarConfig,
  getPolarProducts,
  isPolarEnabled,
} from "@/lib/feature-flags";
import { getUserOrgRole, getImpersonationState } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { BillingCustomerConflictError, ensurePolarCustomerAndLink } from "@/lib/services/organization-customer";
import { customerRemovedResponse, isCustomerGone, isCustomerStateGone } from "@/lib/billing/customer-removed";
import { createPolarClient } from "@/lib/billing/polar-client";
import { countSeatsInUse, PRO_INCLUDED_MEMBERS } from "@/lib/billing/member-seats";
import { getCurrentUser } from "@/lib/session";
import { db } from "@/utils/db";
import { eq } from "drizzle-orm";
import { isOrgPendingDeletion, pendingDeletionResponse } from "@/lib/deletion/org-state";
import { withNextPath } from "@/lib/auth/safe-next-path";
import { billingRateLimitResponse } from "@/lib/billing/billing-rate-limit";
import { readJsonBody } from "@/lib/http/read-capped-json";

// Fail soft: a continuation too long for a provider URL is dropped rather than failing checkout.
const MAX_SUCCESS_URL = 2000;

function withinBudget(withNext: string, base: string): string {
  return withNext.length <= MAX_SUCCESS_URL ? withNext : base;
}

function successUrl(appUrl: string, organizationId: string, next: string | undefined): string {
  const base = `${appUrl}/billing/success?checkout_id={CHECKOUT_ID}&organization_id=${encodeURIComponent(organizationId)}`;
  return withinBudget(withNextPath(base, next), base);
}

const checkoutSchema = z.object({
  plan: z.enum(["plus", "pro"]),
  organizationId: z.string().uuid().optional(),
  // Continuation after checkout (e.g. a pre-filled monitor form). Sanitized again below; never logged.
  next: z.string().max(7000).optional(),
}).strict();

const HTTPS_APP_URL_REQUIRED = "Production billing requires an HTTPS application URL";

function getAppUrl(request: NextRequest) {
  const configured = process.env.NEXT_PUBLIC_APP_URL ?? process.env.BETTER_AUTH_URL;
  const url = new URL(configured || request.nextUrl.origin);

  if (process.env.NODE_ENV === "production" && url.protocol !== "https:") {
    throw new Error(HTTPS_APP_URL_REQUIRED);
  }

  return url.origin;
}

export async function POST(request: NextRequest) {
  const originError = requireSameOriginRequest(request);
  if (originError) return originError;

  try {
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    if (await isOrgPendingDeletion(organizationId, { fresh: true })) return pendingDeletionResponse();
    if (isCliAuth) {
      return NextResponse.json(
        { error: "Billing checkout requires an interactive browser session" },
        { status: 403 }
      );
    }
    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization found" },
        { status: 400 }
      );
    }

    const role = await getUserOrgRole(userId, organizationId);
    if (role !== Role.ORG_OWNER) {
      return NextResponse.json(
        { error: "Only the organization owner can start checkout" },
        { status: 403 }
      );
    }
    // Support impersonation must never reach the owner's payment flows.
    const impersonation = await getImpersonationState();
    if (impersonation === "unknown") {
      return NextResponse.json(
        { error: "Could not verify your session. Please try again." },
        { status: 503 }
      );
    }
    if (impersonation === "impersonated") {
      return NextResponse.json(
        { error: "Billing is unavailable while impersonating a user" },
        { status: 403 }
      );
    }

    const limited = await billingRateLimitResponse(userId, "checkout");
    if (limited) return limited;
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const parsed = checkoutSchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid checkout request" }, { status: 400 });
    }
    if (parsed.data.organizationId && parsed.data.organizationId !== organizationId) {
      return NextResponse.json({ error: "Selected organization changed. Refresh before subscribing." }, { status: 409 });
    }

    if (!isPolarEnabled()) {
      return NextResponse.json(
        { error: "Polar billing is not configured" },
        { status: 503 }
      );
    }

    const [org, config, products] = await Promise.all([
      db.query.organization.findFirst({
        where: eq(organization.id, organizationId),
        columns: {
          id: true,
          polarCustomerId: true,
          subscriptionStatus: true,
          subscriptionEndsAt: true,
        },
      }),
      Promise.resolve(getPolarConfig()),
      Promise.resolve(getPolarProducts()),
    ]);

    if (org && !org.polarCustomerId) {
      const user = await getCurrentUser();
      if (user?.id === userId) {
        org.polarCustomerId = await ensurePolarCustomerAndLink(user.id, user.email, user.name, organizationId, { throwOnError: true });
      }
    }
    if (!org?.polarCustomerId) {
      return NextResponse.json(
        { error: "Billing customer setup is incomplete. Please refresh and try again." },
        { status: 409 }
      );
    }
    if (!config || !products) {
      return NextResponse.json(
        { error: "Polar billing configuration is incomplete" },
        { status: 503 }
      );
    }

    const hasCurrentSubscription =
      org.subscriptionStatus === "active" ||
      org.subscriptionStatus === "past_due" ||
      (org.subscriptionStatus === "canceled" &&
        Boolean(
          org.subscriptionEndsAt &&
            new Date(org.subscriptionEndsAt).getTime() > Date.now()
        ));
    if (hasCurrentSubscription) {
      return NextResponse.json(
        {
          error:
            "This organization already has a subscription. Use Manage subscription to change the plan.",
          code: "subscription_exists",
        },
        { status: 409 }
      );
    }

    const polar = createPolarClient({
      accessToken: config.accessToken,
      server: config.server,
    });
    // Webhooks can lag a completed payment; ask Polar so a second tab cannot open a duplicate subscription.
    // A race between two simultaneous tabs is closed by Polar's allow_multiple_subscriptions=false on the organization.
    let customerState: Awaited<ReturnType<typeof polar.customers.getState>>;
    try {
      customerState = await polar.customers.getState(org.polarCustomerId);
    } catch (error) {
      if (isCustomerGone(error)) return customerRemovedResponse();
      throw error;
    }
    if (isCustomerStateGone(customerState)) return customerRemovedResponse();
    // Legacy orgs can share a customer: skip subscriptions tagged to another org, block untagged ones (fail closed).
    const ownsActiveSubscription = customerState.active_subscriptions.some((subscription) => {
      const referenceId = (subscription.metadata as Record<string, unknown> | undefined)?.referenceId;
      return typeof referenceId !== "string" || referenceId === organizationId;
    });
    if (ownsActiveSubscription) {
      return NextResponse.json(
        {
          error:
            "This organization already has a subscription. Refresh in a minute, or use Manage subscription to change the plan.",
          code: "subscription_exists",
        },
        { status: 409 }
      );
    }
    const appUrl = getAppUrl(request);
    const productId =
      parsed.data.plan === "plus"
        ? products.plusProductId
        : products.proProductId;

    const checkout = await polar.checkouts.create({
      customer_id: org.polarCustomerId,
      products: [productId],
      success_url: successUrl(appUrl, organizationId, parsed.data.next),
      // Going back from checkout keeps the continuation too, under the same length budget.
      return_url: withinBudget(withNextPath(`${appUrl}/subscribe`, parsed.data.next), `${appUrl}/subscribe`),
      metadata: { referenceId: organizationId },
      allow_discount_codes: true,
      // Pro bills seats as total members (the included ones are free); start at no less than in use.
      ...(parsed.data.plan === "pro"
        ? { units: Math.max(PRO_INCLUDED_MEMBERS, await countSeatsInUse(db, organizationId)) }
        : {}),
    });

    return NextResponse.json({ url: checkout.url });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    if (error instanceof BillingCustomerConflictError) {
      return NextResponse.json({ error: error.message, code: "billing_customer_conflict" }, { status: 409 });
    }
    // Status only: a provider error body can echo the customer's email. Our own configuration error is safe to name.
    const detail = error instanceof Error && error.message === HTTPS_APP_URL_REQUIRED ? HTTPS_APP_URL_REQUIRED : `${error instanceof Error ? error.name : "unknown error"}, status ${String((error as { statusCode?: unknown })?.statusCode ?? "unknown")}`;
    console.error(`[Billing] Failed to create Polar checkout (${detail})`);
    return NextResponse.json(
      { error: "Failed to start billing checkout" },
      { status: 502 }
    );
  }
}
