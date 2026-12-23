import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/utils/db";
import { organization } from "@/db/schema";
import { isUuid } from "@/lib/uuid";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { getUserOrgRole, isImpersonatedSession } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { checkAdminRateLimit } from "@/lib/session-security";
import { clearRequestCache } from "@/lib/session-cache";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { isFreshSession, reauthRequiredResponse } from "@/lib/deletion/reauth";
import { OrgPendingDeletionError, isOrgPendingDeletion, pendingDeletionResponse } from "@/lib/deletion/org-state";
import { TransferOwnershipError, sendOwnershipTransferEmails, transferOwnership } from "@/lib/services/transfer-ownership";

const schema = z.object({
  memberId: z.string().refine(isUuid),
  confirmName: z.string(),
}).strict();

/**
 * POST /api/organizations/[id]/transfer-ownership
 * The owner hands the organization to an existing member and becomes an Org Admin. Same confirmations as deleting it:
 * the typed organization name and a recent sign-in, never from an impersonated session.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { userId, isCliAuth } = await requireUserAuthContext();
    if (isCliAuth) return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    const originError = requireSameOriginRequest(request);
    if (originError) return originError;
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: "Organization not found" }, { status: 404 });
    const role = await getUserOrgRole(userId, id);
    if (!role) return NextResponse.json({ error: "Organization not found" }, { status: 404 });
    if (role !== Role.ORG_OWNER) return NextResponse.json({ error: "Only organization owners can transfer ownership" }, { status: 403 });
    if (await isImpersonatedSession()) return NextResponse.json({ error: "Stop impersonating before transferring ownership" }, { status: 403 });
    if (!(await checkAdminRateLimit(userId, "transfer_ownership", 5, 10 * 60 * 1000)).allowed) {
      return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    }
    if (await isOrgPendingDeletion(id, { fresh: true })) return pendingDeletionResponse();

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const parsed = schema.safeParse(read.body);
    if (!parsed.success) return NextResponse.json({ error: "Choose a member and type the organization name to confirm" }, { status: 400 });
    const [org] = await db.select({ name: organization.name }).from(organization).where(eq(organization.id, id)).limit(1);
    if (!org) return NextResponse.json({ error: "Organization not found" }, { status: 404 });
    if (parsed.data.confirmName.trim() !== org.name.trim()) {
      return NextResponse.json({ error: "Type the organization name exactly to confirm", code: "CONFIRM_NAME_MISMATCH" }, { status: 400 });
    }
    if (!(await isFreshSession())) return reauthRequiredResponse();

    const transfer = await transferOwnership({ organizationId: id, actorUserId: userId, newOwnerUserId: parsed.data.memberId });
    clearRequestCache();
    // Off the request path: the transfer is done whether or not the emails go out.
    void sendOwnershipTransferEmails(transfer);
    return NextResponse.json({ success: true, data: { newOwnerId: parsed.data.memberId, yourRole: Role.ORG_ADMIN } });
  } catch (error) {
    if (error instanceof TransferOwnershipError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof OrgPendingDeletionError) return pendingDeletionResponse();
    if (isAuthError(error)) return NextResponse.json({ error: error instanceof Error ? error.message : "Authentication required" }, { status: authErrorStatus(error) });
    const failure = error as { code?: string; cause?: { code?: string } } | null;
    if (failure?.code === "55P03" || failure?.cause?.code === "55P03") {
      return NextResponse.json({ error: "The organization is busy. Try again in a moment." }, { status: 409 });
    }
    console.error("Failed to transfer organization ownership:", error);
    return NextResponse.json({ error: "Failed to transfer ownership" }, { status: 500 });
  }
}
