import { NextRequest, NextResponse } from "next/server";

import { organization } from "@/db/schema";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { getPolarConfig, isPolarEnabled } from "@/lib/feature-flags";
import { getUserOrgRole, getImpersonationState } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { db } from "@/utils/db";
import { createPolarClient } from "@/lib/billing/polar-client";
import { customerRemovedResponse, isCustomerGone, isCustomerStateGone } from "@/lib/billing/customer-removed";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { billingRateLimitResponse } from "@/lib/billing/billing-rate-limit";
import { isOrgPendingDeletion, pendingDeletionResponse } from "@/lib/deletion/org-state";
import { readJsonBody } from "@/lib/http/read-capped-json";

export async function POST(request: NextRequest) {
  const originError = requireSameOriginRequest(request);
  if (originError) return originError;

  try {
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    if (isCliAuth) {
      return NextResponse.json(
        { error: "Customer portal access requires an interactive browser session" },
        { status: 403 }
      );
    }
    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization found" },
        { status: 400 }
      );
    }
    let body: unknown = {};
    if (request.headers.get("content-type")?.includes("application/json")) {
      const read = await readJsonBody(request);
      if (read instanceof NextResponse) return read;
      body = read.body;
    }
    const parsed = z.object({ organizationId: z.string().uuid().optional() }).strict().safeParse(body);
    if (!parsed.success) return NextResponse.json({ error: "Invalid portal request" }, { status: 400 });
    if (parsed.data.organizationId && parsed.data.organizationId !== organizationId) {
      return NextResponse.json({ error: "Selected organization changed. Refresh before managing the subscription." }, { status: 409 });
    }

    const role = await getUserOrgRole(userId, organizationId);
    if (role !== Role.ORG_OWNER) {
      return NextResponse.json(
        { error: "Only the organization owner can open the customer portal" },
        { status: 403 }
      );
    }
    // Deletion already cancelled the plan; the portal could undo that or upgrade an organization being deleted.
    if (await isOrgPendingDeletion(organizationId, { fresh: true })) return pendingDeletionResponse();
    // The portal can cancel the plan, change the card and show invoices.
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

    const limited = await billingRateLimitResponse(userId, "portal");
    if (limited) return limited;
    if (!isPolarEnabled()) {
      return NextResponse.json(
        { error: "Polar billing is not configured" },
        { status: 503 }
      );
    }

    const org = await db.query.organization.findFirst({
      where: eq(organization.id, organizationId),
      columns: { polarCustomerId: true },
    });
    const config = getPolarConfig();
    if (!org?.polarCustomerId || !config) {
      return NextResponse.json(
        { error: "Billing customer setup is incomplete" },
        { status: 409 }
      );
    }

    // A legacy customer shared by several organizations would show this owner another organization's plan and invoices.
    const sharing = await db.query.organization.findFirst({
      where: and(eq(organization.polarCustomerId, org.polarCustomerId), ne(organization.id, organizationId)),
      columns: { id: true },
    });
    if (sharing) {
      return NextResponse.json(
        { error: "This billing customer is shared with another organization. Contact support to manage billing." },
        { status: 409 }
      );
    }

    const configuredUrl = process.env.NEXT_PUBLIC_APP_URL ?? process.env.BETTER_AUTH_URL;
    const appUrl = new URL(configuredUrl || request.nextUrl.origin);
    if (process.env.NODE_ENV === "production" && appUrl.protocol !== "https:") {
      throw new Error("Production billing requires an HTTPS application URL");
    }

    const polar = createPolarClient({
      accessToken: config.accessToken,
      server: config.server,
    });
    // Session creation rejects a deleted customer as a validation error, so check the state first: it answers 404 or 200 with deleted_at set.
    try {
      if (isCustomerStateGone(await polar.customers.getState(org.polarCustomerId))) return customerRemovedResponse();
    } catch (error) {
      if (isCustomerGone(error)) return customerRemovedResponse();
      throw error;
    }
    const session = await polar.customerSessions.create({
      customer_id: org.polarCustomerId,
      return_url: `${appUrl.origin}/org-admin?tab=subscription`,
    });

    return NextResponse.json({ url: session.customer_portal_url });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    // Name and status only: a provider error message embeds the response body.
    console.error(`[Billing] Failed to create Polar customer portal session (${error instanceof Error ? error.name : "unknown error"}, status ${String((error as { statusCode?: unknown })?.statusCode ?? "unknown")})`);
    return NextResponse.json(
      { error: "Failed to open customer portal" },
      { status: 502 }
    );
  }
}
