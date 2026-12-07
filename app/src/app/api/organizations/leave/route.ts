import { z } from "zod";
import { NextRequest, NextResponse } from "next/server";
import { authErrorStatus, isAuthError, requireUserAuthContext } from "@/lib/auth-context";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { leaveOrganization, LeaveOrganizationError } from "@/lib/services/leave-organization";
import { isOrgPendingDeletion, pendingDeletionResponse } from "@/lib/deletion/org-state";
import { readJsonBody } from "@/lib/http/read-capped-json";

const schema = z.object({ organizationId: z.string().uuid() }).strict();

export async function POST(request: NextRequest) {
  const originError = requireSameOriginRequest(request);
  if (originError) return originError;
  const read = await readJsonBody(request);
  if (read instanceof NextResponse) return read;
  const parsed = schema.safeParse(read.body);
  if (!parsed.success) return NextResponse.json({ error: "A valid organization ID is required" }, { status: 400 });
  try {
    // Only the caller's own active organization is revealed as pending: authenticate and match it first.
    const { organizationId } = await requireUserAuthContext();
    if (organizationId === parsed.data.organizationId && (await isOrgPendingDeletion(organizationId, { fresh: true }))) return pendingDeletionResponse();
    return NextResponse.json({ success: true, data: await leaveOrganization(parsed.data.organizationId) });
  } catch (error) {
    if (error instanceof LeaveOrganizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (isAuthError(error)) {
      return NextResponse.json({ error: "Authentication required" }, { status: authErrorStatus(error) });
    }
    console.error("Failed to leave organization:", error);
    return NextResponse.json({ error: "Failed to leave organization" }, { status: 500 });
  }
}
