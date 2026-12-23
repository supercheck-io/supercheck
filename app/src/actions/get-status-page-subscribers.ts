"use server";

import { safeErrorFields } from "@/lib/log-safe-error";
import { db } from "@/utils/db";
import { hashVerificationToken, resolveWebhookSecret } from "@/lib/subscriber-tokens";
import { ensurePendingWebhookSecret } from "@/lib/pending-webhook-secret";
import { statusPageSubscribers, statusPages } from "@/db/schema";
import { eq, and, isNull, lt, or } from "drizzle-orm";
import { requireProjectContext } from "@/lib/project-context";
import { requirePermissions, hasPermission, getImpersonationState } from "@/lib/rbac/middleware";
import { logAuditEvent } from "@/lib/audit-logger";
import { EmailService } from "@/lib/email-service";
import { renderStatusPageVerificationEmail } from "@/lib/email-renderer";
import { statusPageEmailLogoUrl } from "@/lib/incident-notifications/status-page-email-logo";
import { z } from "zod";
import { generateWebhookSecret } from "@/lib/webhook-utils";
import { sendWebhookChallenge } from "@/lib/incident-notifications/webhook-verification";
import { emailAppUrl } from "@/emails/base-layout";
import { publicStatusPageName } from "@/lib/status-pages/public-name";

// UUID validation schema
const uuidSchema = z.string().guid("Invalid ID format");

export async function rotateSubscriberWebhookSecret(subscriberId: string) {
  try {
    if (!uuidSchema.safeParse(subscriberId).success) {
      return { success: false, message: "Invalid subscriber ID" };
    }
    const { organizationId, project } = await requireProjectContext();
    const { userId } = await requirePermissions(
      { status_page: ["update"] },
      { organizationId, projectId: project.id },
    );
    // The new signing secret is returned in plaintext and outlives the session, so an impersonating admin must not mint it.
    const impersonation = await getImpersonationState();
    if (impersonation !== "none") {
      const unknown = impersonation === "unknown"; // lookup failed: still refuse, but do not claim impersonation
      await logAuditEvent({
        userId,
        organizationId,
        action: "webhook_secret_rotate_impersonation_blocked",
        resource: "status_page_subscriber",
        resourceId: subscriberId,
        metadata: { projectId: project.id, reason: unknown ? "impersonation_state_unknown" : "impersonated_session" },
        success: false,
      });
      return {
        success: false,
        message: unknown
          ? "Could not verify the session. Please try again."
          : "Signing secrets cannot be rotated while impersonating a user",
      };
    }
    const subscriber = await db.query.statusPageSubscribers.findFirst({
      where: and(
        eq(statusPageSubscribers.id, subscriberId),
        eq(statusPageSubscribers.mode, "webhook"),
        isNull(statusPageSubscribers.purgeAt),
      ),
    });
    if (!subscriber || !(await verifyStatusPageOwnership(subscriber.statusPageId, organizationId, project.id))) {
      return { success: false, message: "Subscriber not found or access denied" };
    }
    // A pending row has no proven owner: its secret is only ever set by a verifying challenge ("Resend challenge").
    if (!subscriber.verifiedAt) {
      return { success: false, message: "Verify the endpoint first; the signing secret is sent with the verification challenge" };
    }
    if (subscriber.quarantinedAt) {
      return { success: false, message: "Re-enable this endpoint before rotating its signing secret" };
    }
    // The endpoint receives the new secret in a challenge and it is stored only in that challenge's activation
    // write, so the secret shown to the admin is the one stored, and a failed challenge changes nothing.
    // The challenge is signed with the current secret, so the endpoint accepts a new one only from us.
    const currentSecret = resolveWebhookSecret(subscriber);
    if (!currentSecret) return { success: false, message: "The current signing secret could not be read, so it cannot be rotated" };
    const webhookSecret = generateWebhookSecret();
    const challenge = await sendWebhookChallenge({
      subscriberId: subscriber.id,
      endpoint: subscriber.endpoint ?? "",
      statusPageId: subscriber.statusPageId,
      revealReason: true,
      rotate: true,
      webhookSecret,
      currentSecret,
    });
    if (!challenge.verified) return { success: false, message: `Rotation failed: ${challenge.error}` };
    await logAuditEvent({
      userId,
      organizationId,
      action: "webhook_secret_rotated",
      resource: "status_page_subscriber",
      resourceId: subscriberId,
      metadata: { projectId: project.id, statusPageId: subscriber.statusPageId },
      success: true,
    });
    return { success: true, webhookSecret, message: "Signing secret rotated and sent to the endpoint" };
  } catch (error) {
    console.error("Error rotating subscriber signing secret:", safeErrorFields(error));
    return { success: false, message: "Failed to rotate signing secret" };
  }
}

/** One admin challenge per minute: failed attempts count too, since each one POSTs to the endpoint. */
const WEBHOOK_RESEND_COOLDOWN_MS = 60_000;

/**
 * Send a fresh ownership challenge to a pending webhook subscriber.
 *
 * SECURITY: Requires authentication, update permission, and status page
 * ownership. The endpoint comes from the stored row, never from the caller.
 */
export async function resendWebhookVerification(subscriberId: string) {
  try {
    if (!uuidSchema.safeParse(subscriberId).success)
      return { success: false, message: "Invalid subscriber ID" };

    const { organizationId, project } = await requireProjectContext();
    const { userId } = await requirePermissions(
      { status_page: ["update"] },
      { organizationId, projectId: project.id },
    );

    const subscriber = await db.query.statusPageSubscribers.findFirst({
      where: and(
        eq(statusPageSubscribers.id, subscriberId),
        eq(statusPageSubscribers.mode, "webhook"),
        isNull(statusPageSubscribers.purgeAt),
      ),
    });
    if (!subscriber || !subscriber.endpoint)
      return { success: false, message: "Subscriber not found" };

    const statusPage = await verifyStatusPageOwnership(
      subscriber.statusPageId,
      organizationId,
      project.id,
    );
    if (!statusPage)
      return { success: false, message: "Access denied" };
    if (subscriber.verifiedAt)
      return { success: false, message: "Subscriber is already verified" };

    // Verification sends the stored secret (a new one, saved first, only when none can be read) to the endpoint in the challenge; only this admin also sees it. Like rotation, an impersonating admin must not mint it.
    const impersonation = await getImpersonationState();
    if (impersonation !== "none") {
      const unknown = impersonation === "unknown"; // lookup failed: still refuse, but do not claim impersonation
      await logAuditEvent({
        userId,
        organizationId,
        action: "webhook_verify_impersonation_blocked",
        resource: "status_page_subscriber",
        resourceId: subscriberId,
        metadata: { projectId: project.id, reason: unknown ? "impersonation_state_unknown" : "impersonated_session" },
        success: false,
      });
      return {
        success: false,
        message: unknown
          ? "Could not verify the session. Please try again."
          : "Webhook endpoints cannot be verified while impersonating a user",
      };
    }
    const webhookSecret = await ensurePendingWebhookSecret(subscriber);
    const challenge = await sendWebhookChallenge({
      subscriberId: subscriber.id,
      endpoint: subscriber.endpoint,
      statusPageId: subscriber.statusPageId,
      revealReason: true,
      webhookSecret,
      cooldownMs: WEBHOOK_RESEND_COOLDOWN_MS,
    });
    if (!challenge.verified)
      return { success: false, message: `Verification failed: ${challenge.error}` };

    await logAuditEvent({
      userId,
      organizationId,
      action: "webhook_secret_rotated",
      resource: "status_page_subscriber",
      resourceId: subscriber.id,
      metadata: { projectId: project.id, statusPageId: subscriber.statusPageId, reason: "verified_by_admin_resend" },
      success: true,
    });
    return { success: true, webhookSecret, message: "Webhook endpoint verified" };
  } catch (error) {
    console.error("Error resending webhook verification:", safeErrorFields(error));
    return { success: false, message: "Failed to resend verification" };
  }
}

/**
 * Helper function to verify status page ownership
 */
async function verifyStatusPageOwnership(
  statusPageId: string,
  organizationId: string,
  projectId: string
): Promise<{
  id: string;
  name: string;
  headline: string | null;
  subdomain: string;
  language: string;
  transactionalLogo: string | null;
} | null> {
  const statusPage = await db.query.statusPages.findFirst({
    where: and(
      eq(statusPages.id, statusPageId),
      eq(statusPages.organizationId, organizationId),
      eq(statusPages.projectId, projectId)
    ),
    columns: {
      id: true,
      name: true,
      headline: true,
      subdomain: true,
      language: true,
      transactionalLogo: true,
    },
  });
  return statusPage ?? null;
}

/**
 * Slack incoming-webhook URLs are bearer credentials owned by the subscriber,
 * so the dashboard only ever sees a masked form (host + last 4 characters).
 */
function maskSlackEndpoint(endpoint: string | null): string | null {
  if (!endpoint) return endpoint;
  try {
    return `${new URL(endpoint).host}/…${endpoint.slice(-4)}`;
  } catch {
    return "…" + endpoint.slice(-4);
  }
}

/** Viewers see only scheme and host of a generic webhook URL: the path or query may carry a bearer token. */
function maskWebhookEndpoint(endpoint: string | null): string | null {
  if (!endpoint) return endpoint;
  try {
    return `${new URL(endpoint).origin}/…`;
  } catch {
    return "…";
  }
}

/**
 * Get subscribers for a status page (authenticated, for internal management)
 *
 * SECURITY:
 * - Requires authentication via requireProjectContext
 * - Requires read permission on status_page resource
 * - Verifies ownership (status page belongs to user's org AND project)
 */
export async function getStatusPageSubscribers(statusPageId: string) {
  try {
    // Validate UUID
    if (!uuidSchema.safeParse(statusPageId).success) {
      return {
        success: false,
        message: "Invalid status page ID",
        subscribers: [],
        stats: { total: 0, verified: 0, pending: 0, quarantined: 0 },
      };
    }

    const { organizationId, project } = await requireProjectContext();

    await requirePermissions(
      { status_page: ["view"] },
      { organizationId, projectId: project.id }
    );

    // SECURITY: Verify ownership
    const statusPage = await verifyStatusPageOwnership(statusPageId, organizationId, project.id);
    if (!statusPage) {
      return {
        success: false,
        message: "Status page not found or access denied",
        subscribers: [],
        stats: { total: 0, verified: 0, pending: 0, quarantined: 0 },
      };
    }

    const subscribers = await db.query.statusPageSubscribers.findMany({
      where: and(
        eq(statusPageSubscribers.statusPageId, statusPageId),
        isNull(statusPageSubscribers.purgeAt) // Only show active subscribers
      ),
      // SECURITY: explicit allow-list; never serialize webhookSecret or
      // verification/unsubscribe tokens to the client.
      columns: {
        id: true,
        email: true,
        endpoint: true,
        mode: true,
        verifiedAt: true,
        quarantinedAt: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: (subscribers, { desc }) => [desc(subscribers.createdAt)],
    });

    // Only callers who can manage subscribers get a full generic webhook URL.
    const canManage = await hasPermission("status_page", "update", { organizationId, projectId: project.id });

    // Calculate stats
    // Quarantined endpoints receive nothing, so they are not "verified" for delivery.
    const quarantinedCount = subscribers.filter((s) => s.quarantinedAt).length;
    const verifiedCount = subscribers.filter(
      (s) => s.verifiedAt && !s.quarantinedAt,
    ).length;
    const pendingCount = subscribers.filter((s) => !s.verifiedAt).length;

    return {
      success: true,
      subscribers: subscribers.map((s) =>
        s.mode === "slack"
          ? { ...s, endpoint: canManage ? maskSlackEndpoint(s.endpoint) : maskWebhookEndpoint(s.endpoint) }
          : s.mode === "webhook" && !canManage
            ? { ...s, endpoint: maskWebhookEndpoint(s.endpoint) }
            : s
      ),
      stats: {
        total: subscribers.length,
        verified: verifiedCount,
        pending: pendingCount,
        quarantined: quarantinedCount,
      },
    };
  } catch (error) {
    console.error("Error fetching subscribers:", error);
    return {
      success: false,
      message: "Failed to fetch subscribers",
      subscribers: [],
      stats: { total: 0, verified: 0, pending: 0, quarantined: 0 },
    };
  }
}

/**
 * Delete a subscriber (authenticated, for internal management)
 *
 * SECURITY:
 * - Requires authentication and ownership verification
 */
export async function deleteSubscriber(subscriberId: string) {
  try {
    // Validate UUID
    if (!uuidSchema.safeParse(subscriberId).success) {
      return { success: false, message: "Invalid subscriber ID" };
    }

    const { organizationId, project } = await requireProjectContext();

    await requirePermissions(
      { status_page: ["update"] },
      { organizationId, projectId: project.id }
    );

    // Get subscriber to verify ownership
    const subscriber = await db.query.statusPageSubscribers.findFirst({
      where: eq(statusPageSubscribers.id, subscriberId),
    });

    if (!subscriber) {
      return { success: false, message: "Subscriber not found" };
    }

    // SECURITY: Verify status page ownership
    const statusPage = await verifyStatusPageOwnership(
      subscriber.statusPageId,
      organizationId,
      project.id
    );
    if (!statusPage) {
      return { success: false, message: "Access denied" };
    }

    // Soft delete by setting purge date
    const purgeDate = new Date();
    purgeDate.setDate(purgeDate.getDate() + 30);

    await db
      .update(statusPageSubscribers)
      .set({
        purgeAt: purgeDate,
        webhookVerificationTokenHash: null,
        webhookVerificationExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(eq(statusPageSubscribers.id, subscriberId));

    return {
      success: true,
      message: "Subscriber removed successfully",
    };
  } catch (error) {
    console.error("Error deleting subscriber:", error);
    return {
      success: false,
      message: "Failed to remove subscriber",
    };
  }
}

/**
 * Resend verification email (authenticated, for internal management)
 *
 * SECURITY:
 * - Requires authentication and ownership verification
 *
 * FIX: Uses correct verification URL (/status/verify/) instead of wrong path
 * FIX: Updates updatedAt when regenerating token so expiry logic works correctly
 */
export async function resendVerificationEmail(subscriberId: string) {
  try {
    // Validate UUID
    if (!uuidSchema.safeParse(subscriberId).success) {
      return { success: false, message: "Invalid subscriber ID" };
    }

    const { organizationId, project } = await requireProjectContext();

    await requirePermissions(
      { status_page: ["update"] },
      { organizationId, projectId: project.id }
    );

    const subscriber = await db.query.statusPageSubscribers.findFirst({
      where: eq(statusPageSubscribers.id, subscriberId),
    });

    // Webhook/Slack rows have no mailbox and unsubscribed addresses opted out.
    if (!subscriber || subscriber.mode !== "email" || subscriber.purgeAt) {
      return { success: false, message: "Subscriber not found" };
    }

    // SECURITY: Verify status page ownership
    const statusPage = await verifyStatusPageOwnership(
      subscriber.statusPageId,
      organizationId,
      project.id
    );
    if (!statusPage) {
      return { success: false, message: "Access denied" };
    }

    if (subscriber.verifiedAt) {
      return { success: false, message: "Subscriber is already verified" };
    }

    // Check rate limiting (5 minutes based on updatedAt)
    const updatedAt = subscriber.updatedAt
      ? new Date(subscriber.updatedAt)
      : new Date(subscriber.createdAt || Date.now());
    const now = new Date();
    const minutesSinceUpdate = (now.getTime() - updatedAt.getTime()) / (1000 * 60);

    if (minutesSinceUpdate < 5) {
      return {
        success: false,
        message: `Please wait ${Math.ceil(5 - minutesSinceUpdate)} minutes before resending`,
      };
    }

    // Generate new verification token
    const newVerificationToken = Array.from(
      crypto.getRandomValues(new Uint8Array(32)),
      (byte) => byte.toString(16).padStart(2, "0")
    ).join("");

    // Claim the resend in one UPDATE (cooldown included) so concurrent resends cannot each rotate and send.
    const claimed = await db
      .update(statusPageSubscribers)
      .set({
        verificationTokenHash: hashVerificationToken(newVerificationToken),
        verificationToken: null,
        updatedAt: new Date(), // This is now used for token expiry
      })
      .where(
        and(
          eq(statusPageSubscribers.id, subscriberId),
          isNull(statusPageSubscribers.verifiedAt),
          or(
            isNull(statusPageSubscribers.updatedAt),
            lt(statusPageSubscribers.updatedAt, new Date(Date.now() - 5 * 60 * 1000)),
          ),
        ),
      )
      .returning({ id: statusPageSubscribers.id });
    if (claimed.length === 0) {
      return { success: false, message: "Please wait a few minutes before resending" };
    }

    // Send verification email; on failure put the old link back so it keeps working and the cooldown is not consumed.
    const rotatedHash = hashVerificationToken(newVerificationToken);
    let sent = false;
    let skipped = false;
    try {
      const emailService = EmailService.getInstance();
      const baseUrl = emailAppUrl();
      // FIX: Use correct verification URL path
      const verificationUrl = `${baseUrl}/status/verify/${newVerificationToken}`;

      // Render email using react-email template
      const emailContent = await renderStatusPageVerificationEmail({
        verificationUrl,
        statusPageName: publicStatusPageName(statusPage),
        language: statusPage.language,
        logoUrl: statusPageEmailLogoUrl(statusPage.transactionalLogo),
      });

      const result = await emailService.sendEmail({
        to: subscriber.email || "",
        subject: emailContent.subject,
        text: emailContent.text,
        html: emailContent.html,
      });

      skipped = Boolean(result.skipped);
      sent = result.success && !skipped;
      if (!sent) {
        console.error("Failed to send verification email:", safeErrorFields(result.error));
      }
    } catch (emailError) {
      console.error("Error sending verification email:", emailError);
    }

    if (!sent) {
      await db
        .update(statusPageSubscribers)
        .set({
          verificationTokenHash: subscriber.verificationTokenHash,
          verificationToken: subscriber.verificationToken,
          updatedAt: subscriber.updatedAt,
        })
        .where(
          and(
            eq(statusPageSubscribers.id, subscriberId),
            eq(statusPageSubscribers.verificationTokenHash, rotatedHash),
            isNull(statusPageSubscribers.verifiedAt), // never undo a subscriber who verified after a slow send
          ),
        );
      return {
        success: false,
        message: skipped
          ? "This address cannot receive email."
          : "Failed to send verification email. Please try again later.",
      };
    }

    return {
      success: true,
      message: "Verification email sent successfully",
    };
  } catch (error) {
    console.error("Error resending verification email:", error);
    return {
      success: false,
      message: "Failed to resend verification email",
    };
  }
}
