import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { logAuditEvent } from "@/lib/audit-logger";
import { soleMemberOrganizations } from "@/lib/deletion/organization";
import { isFreshSession, reauthRequiredResponse } from "@/lib/deletion/reauth";
import { deleteUserAccount, soleOwnedOrganization } from "@/lib/deletion/user-account";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { safeErrorFields } from "@/lib/log-safe-error";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { isImpersonatedSession } from "@/lib/rbac/middleware";
import { holdsSuperAdminRole } from "@/lib/rbac/super-admin";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { checkAdminRateLimit } from "@/lib/session-security";
import { getCachedAuthSession } from "@/lib/session-cache";

const deleteSchema = z.object({ confirmDeleteOrganizationIds: z.array(z.uuid()).max(100).default([]) }).strict();

/** The signed-in person, or the response that says why this account cannot be deleted here. Only where the mobile app is on, because the app stores ask for it. */
async function requireOwnAccount() {
  if (!isMobileAppEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const current = await getCachedAuthSession();
  if (!current?.user) return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  if (await isImpersonatedSession()) return NextResponse.json({ error: "Stop impersonating before deleting an account" }, { status: 403 });
  return { id: current.user.id, email: current.user.email };
}

const blockedByOwnership = (name: string) =>
  `You are the only owner of ${name}, which has other members. Transfer ownership or delete that organization first, then delete your account.`;

/** What deleting the account takes with it: organizations nobody else is in, and what stops it. */
export async function GET() {
  try {
    const account = await requireOwnAccount();
    if (account instanceof NextResponse) return account;
    const [blocking, organizations, superAdmin] = await Promise.all([soleOwnedOrganization(account.id), soleMemberOrganizations(account.id), holdsSuperAdminRole(account.id)]);
    return NextResponse.json({
      email: account.email,
      organizations,
      blocked: superAdmin
        ? "This account manages the whole installation. Remove its super admin role first."
        : blocking && blockedByOwnership(blocking.name),
    });
  } catch (error) {
    console.error("Account deletion preview error:", safeErrorFields(error));
    return NextResponse.json({ error: "Could not load your account" }, { status: 500 });
  }
}

/** Deletes the signed-in person's own account. Needs a sign-in from the last few minutes. */
export async function DELETE(request: NextRequest) {
  const deletedOrganizationIds: string[] = [];
  try {
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    const account = await requireOwnAccount();
    if (account instanceof NextResponse) return account;
    const limit = await checkAdminRateLimit(account.id, "delete_own_account", 10, 10 * 60 * 1000);
    if (!limit.allowed) return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    if (!(await isFreshSession())) return reauthRequiredResponse();

    const read = await readJsonBody(request, 16 * 1024, { optional: true });
    if (read instanceof NextResponse) return read;
    const parsed = deleteSchema.safeParse(read.body ?? {});
    if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    if (await holdsSuperAdminRole(account.id)) return NextResponse.json({ error: "Remove the super admin role before deleting this account" }, { status: 409 });
    const blocking = await soleOwnedOrganization(account.id);
    if (blocking) return NextResponse.json({ error: blockedByOwnership(blocking.name), code: "sole_owner" }, { status: 409 });

    const result = await deleteUserAccount({
      userId: account.id,
      actorUserId: account.id,
      confirmedOrganizationIds: parsed.data.confirmDeleteOrganizationIds,
      deletedOrganizationIds,
      onOrganizationRequested: (org, requested) =>
        logAuditEvent({
          userId: account.id,
          organizationId: org.id,
          action: "organization_deletion_requested",
          resource: "organization",
          resourceId: org.id,
          metadata: { organizationName: org.name, reason: "account_deletion", purgeAfter: requested.purgeAfter.toISOString(), billing: requested.billing },
          success: true,
        }),
      // The user row is gone in this transaction, so the entry names the account in its details only.
      audit: (tx) =>
        logAuditEvent({
          action: "account_deleted",
          resource: "user",
          resourceId: account.id,
          metadata: { deletedUserId: account.id, ...(deletedOrganizationIds.length ? { deletedOrganizationIds } : {}) },
          success: true,
        }, tx),
    });
    if (!result.ok && result.reason === "confirm_organizations") {
      return NextResponse.json({
        error: "The organizations deleted with your account changed. Check the list and confirm again.",
        code: "confirm_organization_deletion",
        organizations: result.organizations,
      }, { status: 409 });
    }
    if (!result.ok && result.reason === "sole_owner") return NextResponse.json({ error: blockedByOwnership(result.organization.name), code: "sole_owner" }, { status: 409 });
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: 409 });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Account deletion error:", safeErrorFields(error));
    return NextResponse.json({ error: "Could not delete your account. Try again." }, { status: 500 });
  }
}
