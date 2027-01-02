import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { safeErrorFields } from "@/lib/log-safe-error";
import { db } from "@/utils/db";
import { invitation, member, organization, projects, user as userTable } from "@/db/schema";
import { invitedProjectIds } from "@/lib/invitation-project-info";
import { eq, and, gte, inArray, sql } from "drizzle-orm";
import { checkTeamMemberLimit } from "@/lib/middleware/plan-enforcement";
import { insertWithinPlanLimit } from "@/lib/middleware/plan-limit-lock";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { Role } from "@/lib/rbac/permissions";
import { logAuditEvent } from "@/lib/audit-logger";
import { EmailService } from "@/lib/email-service";
import { renderOrganizationInvitationEmail } from "@/lib/email-renderer";
import { hasOnCall } from "@/lib/on-call/plan";
import { isSreEnabled } from "@/sre/lib/feature-gates";
import { getRedisConnection } from "@/lib/queue";
import { withRedisDeadline } from "@/lib/security/redis-deadline";
import { randomUUID } from "node:crypto";

import { isOrgPendingDeletion, pendingDeletionResponse, permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { isUndeliverableRecipient } from "@/lib/email-recipient-policy";
import { emailAppUrl } from "@/emails/base-layout";
// Rate limiting for resend operations (more restrictive than invite creation)
const RESEND_RATE_LIMIT_KEY_PREFIX = "supercheck:invite:resend:ratelimit";
const RESEND_RATE_LIMIT_MAX = 5; // Max 5 resends per hour per user
const RESEND_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour

async function checkResendRateLimit(userId: string): Promise<{ allowed: boolean; retryAfter?: number; unavailable?: boolean; reservation?: { key: string; token: string } }> {
  // One atomic script; a unique member per resend so same-millisecond requests are all counted.
  const reservation = { key: `${RESEND_RATE_LIMIT_KEY_PREFIX}:${userId}`, token: randomUUID() };
  try {
    const redis = await getRedisConnection();
    const retryMs = Number(
      await withRedisDeadline(redis, () => redis!.eval(
        `
      local now = tonumber(ARGV[1])
      local window = tonumber(ARGV[2])
      redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
      if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
        local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
        return math.max(1, tonumber(oldest[2]) + window - now)
      end
      redis.call('ZADD', KEYS[1], now, ARGV[4])
      redis.call('PEXPIRE', KEYS[1], window)
      return 0
    `,
        1,
        reservation.key,
        Date.now(),
        RESEND_RATE_LIMIT_WINDOW_MS,
        RESEND_RATE_LIMIT_MAX,
        reservation.token,
      )),
    );
    return retryMs > 0 ? { allowed: false, retryAfter: Math.ceil(retryMs / 1000) } : { allowed: true, reservation };
  } catch (error) {
    console.error('[RESEND_RATE_LIMIT] Error checking rate limit:', error);
    // A timed-out eval may still run later. Send the removal without the ready gate and without waiting: while
    // ioredis reconnects it queues the zrem after the re-sent eval, so the late slot is removed.
    void getRedisConnection().then((redis) => redis?.zrem(reservation.key, reservation.token)).catch(() => {});
    // Fail closed: without the limiter an admin could send unlimited invitation emails.
    return { allowed: false, unavailable: true, retryAfter: 30 };
  }
}

/** Gives the slot back when no email went out, so a refused or failed resend does not count against the hourly limit. */
async function releaseResendReservation(reservation?: { key: string; token: string }) {
  if (!reservation) return;
  try {
    const redis = await getRedisConnection();
    await withRedisDeadline(redis, () => redis!.zrem(reservation.key, reservation.token));
  } catch (error) {
    console.error('[RESEND_RATE_LIMIT] Error releasing resend quota:', error);
  }
}

/**
 * DELETE /api/organizations/members/invite/[invitationId]
 * Cancel a pending invitation.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ invitationId: string }> }
) {
  const resolvedParams = await params;
  try {
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    if (await isOrgPendingDeletion(organizationId, { fresh: true })) return pendingDeletionResponse();
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }

    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization found" },
        { status: 400 }
      );
    }

    // Check if user is org admin
    const orgRole = await getUserOrgRole(userId, organizationId);
    const isOrgAdmin = orgRole === Role.ORG_ADMIN || orgRole === Role.ORG_OWNER;

    if (!isOrgAdmin) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to cancel invitations");
    }

    // Find the invitation and verify it belongs to this organization
    if (!isUuid((await params).invitationId)) return NextResponse.json({ error: "Invitation not found" }, { status: 404 });
    const existingInvitation = await db
      .select({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        organizationId: invitation.organizationId,
      })
      .from(invitation)
      .where(
        and(
          eq(invitation.id, resolvedParams.invitationId),
          eq(invitation.organizationId, organizationId)
        )
      )
      .limit(1);

    if (existingInvitation.length === 0) {
      return NextResponse.json(
        { error: "Invitation not found" },
        { status: 404 }
      );
    }

    const invite = existingInvitation[0];

    // A declined one can be cleared from the Members list the same way.
    if (invite.status !== "pending" && invite.status !== "rejected") {
      return NextResponse.json(
        { error: "Only pending or declined invitations can be cancelled" },
        { status: 400 }
      );
    }

    // Guard on status so a concurrent accept is not overwritten.
    const [cancelled] = await db
      .update(invitation)
      .set({ status: "cancelled" })
      .where(and(eq(invitation.id, resolvedParams.invitationId), eq(invitation.status, invite.status)))
      .returning({ id: invitation.id });
    if (!cancelled) {
      return NextResponse.json(
        { error: "Invitation is no longer pending" },
        { status: 409 }
      );
    }

    // Log the audit event
    await logAuditEvent({
      userId,
      organizationId,
      action: "invitation_cancelled",
      resource: "invitation",
      resourceId: resolvedParams.invitationId,
      metadata: {
        cancelledEmail: invite.email,
        cancelledRole: invite.role,
        previousStatus: invite.status,
      },
      success: true,
    });

    return NextResponse.json({
      success: true,
      message: "Invitation cancelled successfully",
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Authentication required",
        },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error cancelling invitation:", error);
    return NextResponse.json(
      { error: "Failed to cancel invitation" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/organizations/members/invite/[invitationId]
 * Resend a pending invitation email.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ invitationId: string }> }
) {
  const resolvedParams = await params;
  // Held from the limiter until the email is sent; any other exit gives the slot back.
  let heldReservation: { key: string; token: string } | undefined;
  try {
    const { userId, organizationId, isCliAuth } = await requireUserAuthContext();
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    if (await isOrgPendingDeletion(organizationId, { fresh: true })) return pendingDeletionResponse();
    if (isCliAuth) {
      return NextResponse.json({ error: "Organization administration requires an interactive browser session; CLI tokens are project-scoped" }, { status: 403 });
    }

    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization found" },
        { status: 400 }
      );
    }

    // Check if user is org admin
    const orgRole = await getUserOrgRole(userId, organizationId);
    const isOrgAdmin = orgRole === Role.ORG_ADMIN || orgRole === Role.ORG_OWNER;

    if (!isOrgAdmin) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to resend invitations");
    }

    // Find the invitation and verify it belongs to this organization
    if (!isUuid((await params).invitationId)) return NextResponse.json({ error: "Invitation not found" }, { status: 404 });
    const inviteDetails = await db
      .select({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
        selectedProjects: invitation.selectedProjects,
        organizationId: invitation.organizationId,
        inviterId: invitation.inviterId,
        orgName: organization.name,
      })
      .from(invitation)
      .innerJoin(organization, eq(invitation.organizationId, organization.id))
      .where(
        and(
          eq(invitation.id, resolvedParams.invitationId),
          eq(invitation.organizationId, organizationId)
        )
      )
      .limit(1);

    if (inviteDetails.length === 0) {
      return NextResponse.json(
        { error: "Invitation not found" },
        { status: 404 }
      );
    }

    const invite = inviteDetails[0];

    if (invite.status !== "pending") {
      return NextResponse.json(
        { error: "Only pending invitations can be resent" },
        { status: 400 }
      );
    }

    // Renewing gives the invitation seven more days, so it needs the same role as creating it.
    const isExpired = new Date() > invite.expiresAt;
    if (isExpired && invite.role === "org_admin" && orgRole !== Role.ORG_OWNER) {
      return NextResponse.json(
        { error: "This Org Admin invitation has expired. Only an organization owner can send it again." },
        { status: 403 }
      );
    }

    // Undeliverable address: nothing to resend, so do not revive the invite, reserve a seat or use a rate-limit slot.
    if (isUndeliverableRecipient(invite.email)) {
      return NextResponse.json({ error: "This address cannot receive email" }, { status: 400 });
    }

    // The projects accepting would give now. Without any, a role that works per project cannot join.
    const invitedIds = invitedProjectIds(invite.selectedProjects).filter(isUuid);
    const assignedProjects = invitedIds.length
      ? await db
          .select({ name: projects.name })
          .from(projects)
          .where(and(inArray(projects.id, invitedIds), eq(projects.organizationId, organizationId), eq(projects.status, "active")))
      : [];
    if ((invite.role === "project_admin" || invite.role === "project_editor") && assignedProjects.length === 0) {
      return NextResponse.json(
        { error: "The projects in this invitation were deleted. Cancel it and invite this person again." },
        { status: 400 }
      );
    }

    // Only count a resend against the limit once the invitation is valid.
    // Rate limit resend operations
    const rateLimitResult = await checkResendRateLimit(userId);
    heldReservation = rateLimitResult.reservation;
    if (!rateLimitResult.allowed) {
      return NextResponse.json(
        { error: rateLimitResult.unavailable ? "Invitations are temporarily unavailable. Please try again shortly." : "Too many resend requests. Please try again later." },
        { 
          status: rateLimitResult.unavailable ? 503 : 429,
          headers: rateLimitResult.retryAfter 
            ? { 'Retry-After': String(rateLimitResult.retryAfter) }
            : undefined
        }
      );
    }

    // Check if invitation is expired - if so, extend the expiry
    const newExpiresAt = new Date();
    newExpiresAt.setDate(newExpiresAt.getDate() + 7);

    if (isExpired) {
      // Reviving an expired invitation reserves a seat again, so it goes through
      // the same locked limit check as creating one.
      const revived = await insertWithinPlanLimit({
        organizationId,
        resource: "members",
        check: checkTeamMemberLimit,
        countRows: async (tx) => {
          const [memberRow] = await tx
            .select({ count: sql<number>`count(*)` })
            .from(member)
            .where(eq(member.organizationId, organizationId));
          // On purpose: an invite to a platform-admin email still reserves a seat; hiding which addresses are platform admins matters more.
          const [pendingRow] = await tx
            .select({ count: sql<number>`count(*)` })
            .from(invitation)
            .where(
              and(
                eq(invitation.organizationId, organizationId),
                eq(invitation.status, "pending"),
                gte(invitation.expiresAt, new Date())
              )
            );
          return Number(memberRow?.count || 0) + Number(pendingRow?.count || 0);
        },
        insert: async (executor) => {
          await executor
            .update(invitation)
            .set({ expiresAt: newExpiresAt })
            .where(eq(invitation.id, resolvedParams.invitationId));
          return true;
        },
      });
      if (!revived.ok) await releaseResendReservation(rateLimitResult.reservation);
      if (!revived.ok && revived.busy) {
        return NextResponse.json(
          { error: "Too many concurrent requests. Please retry shortly." },
          { status: 503, headers: { "Retry-After": "2" } }
        );
      }
      if (!revived.ok) {
        return NextResponse.json(
          { error: revived.check.error || "Team member limit reached" },
          { status: 403 }
        );
      }
    }

    // Send email invitation
    const emailService = EmailService.getInstance();
    const inviteUrl = `${emailAppUrl()}/invite/${invite.id}`;

    // The person who invited them, not whoever sends it again.
    const inviter = await db.query.user.findFirst({ where: eq(userTable.id, invite.inviterId), columns: { name: true, email: true } });
    const emailContent = await renderOrganizationInvitationEmail({
      inviteUrl,
      organizationName: invite.orgName,
      role: invite.role ?? "project_viewer",
      projectNames: assignedProjects.map((p) => p.name),
      inviterName: inviter?.name,
      inviterEmail: inviter?.email,
      expiresAt: isExpired ? newExpiresAt : invite.expiresAt,
      onCall: isSreEnabled() && (await hasOnCall(organizationId)),
    });

    // Someone can have cancelled or answered it since it was read above.
    const [stillPending] = await db.select({ id: invitation.id }).from(invitation)
      .where(and(eq(invitation.id, resolvedParams.invitationId), eq(invitation.status, "pending")));
    if (!stillPending) {
      await releaseResendReservation(rateLimitResult.reservation); // nothing was sent
      return NextResponse.json({ error: "Invitation is no longer pending" }, { status: 409 });
    }

    heldReservation = undefined; // from here the provider may have accepted the message: the slot stays counted
    const emailResult = await emailService.sendEmail({
      to: invite.email,
      subject: emailContent.subject,
      text: emailContent.text,
      html: emailContent.html,
    });

    if (!emailResult.success) {
      await releaseResendReservation(rateLimitResult.reservation); // explicit failure: nothing was sent
      console.error(
        `Failed to resend invitation email for organization ${organizationId}:`,
        safeErrorFields(emailResult.error)
      );
      return NextResponse.json(
        { error: "Failed to send invitation email" },
        { status: 500 }
      );
    }

    // Log the audit event
    await logAuditEvent({
      userId,
      organizationId,
      action: "invitation_resent",
      resource: "invitation",
      resourceId: resolvedParams.invitationId,
      metadata: {
        resentToEmail: invite.email,
        role: invite.role,
        expiryExtended: isExpired,
        previousExpiresAt: isExpired ? invite.expiresAt.toISOString() : undefined,
        newExpiresAt: isExpired ? newExpiresAt.toISOString() : undefined,
      },
      success: true,
    });

    return NextResponse.json({
      success: true,
      message: `Invitation email resent to ${invite.email}`,
      data: {
        emailSent: true,
        expiryExtended: isExpired,
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Authentication required",
        },
        { status: authErrorStatus(error) }
      );
    }
    await releaseResendReservation(heldReservation);
    console.error("Error resending invitation:", error);
    return NextResponse.json(
      { error: "Failed to resend invitation" },
      { status: 500 }
    );
  }
}
