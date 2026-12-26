import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import { member } from "@/db/schema";
import { authErrorStatus, isAuthError, requireUserAuthContext } from "@/lib/auth-context";
import { isOrgPendingDeletion, pendingDeletionResponse, permissionDeniedResponse } from "@/lib/deletion/org-state";
import { previewOffCall } from "@/lib/on-call/off-call";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { isUuid } from "@/lib/uuid";
import { updateMemberSchema } from "@/lib/validations/member";
import { db } from "@/utils/db";

/** Which schedules would stop paging a member with this `role` and these `project`s, or without a role when they are removed. Changes nothing. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ memberId: string }> }) {
  try {
    const { memberId } = await params;
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    if (isCliAuth) return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    if (!organizationId) return NextResponse.json({ error: "No active organization found" }, { status: 400 });
    if (await isOrgPendingDeletion(organizationId)) return pendingDeletionResponse();
    // The same people as the change itself.
    const actorRole = await getUserOrgRole(userId, organizationId);
    if (actorRole !== Role.ORG_ADMIN && actorRole !== Role.ORG_OWNER) return await permissionDeniedResponse(organizationId, "Insufficient permissions to view this member's on-call schedules");

    let projectIds: string[] | null = [];
    const query = request.nextUrl.searchParams;
    if (query.has("role")) {
      const access = updateMemberSchema.safeParse({ role: query.get("role"), selectedProjects: query.getAll("project") });
      if (!access.success) return NextResponse.json({ error: access.error.issues[0]?.message ?? "Invalid request data" }, { status: 400 });
      projectIds = access.data.role === "org_admin" ? null : access.data.role === "project_viewer" ? [] : access.data.selectedProjects;
    }

    const [found] = isUuid(memberId) ? await db.select({ id: member.id }).from(member).where(and(eq(member.userId, memberId), eq(member.organizationId, organizationId))).limit(1) : [];
    if (!found) return NextResponse.json({ error: "Member not found" }, { status: 404 });
    return NextResponse.json({ success: true, offCall: await previewOffCall({ organizationId, userId: memberId }, projectIds) });
  } catch (error) {
    if (isAuthError(error)) return NextResponse.json({ error: error instanceof Error ? error.message : "Authentication required" }, { status: authErrorStatus(error) });
    console.error("Error checking a member's on-call schedules:", error);
    return NextResponse.json({ error: "Failed to check on-call schedules" }, { status: 500 });
  }
}
