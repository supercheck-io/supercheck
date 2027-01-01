import { resolveSubscribers } from "./resolve-subscribers";
import { signUnsubscribeToken } from "@/lib/subscriber-tokens";
import type { NotificationUpdate } from "./notification-update";
import { db } from "@/utils/db";
import { incidents, statusPages, incidentComponents, maintenanceWindows } from "@/db/schema";
import { eq } from "drizzle-orm";
import { EmailService } from "@/lib/email-service";
import { renderIncidentNotificationEmail } from "@/lib/email-renderer";
import { statusPageEmailLogoUrl } from "@/lib/incident-notifications/status-page-email-logo";
import {
  getTranslations,
  getLocaleForLanguage,
} from "@/lib/status-page-translations";
import { getPublicStatusPageUrl } from "@/lib/domain-utils";
import { getEffectiveStatusPageDomain } from "@/lib/status-page-domain";
import { formatMaintenanceWindow, statusPageTimeZone } from "@/lib/incident-schedule";
import { emailAppUrl } from "@/emails/base-layout";
import { publicStatusPageName } from "@/lib/status-pages/public-name";

/**
 * Send incident notification emails to all verified subscribers
 * This is called after an incident is created or updated
 */
export async function sendIncidentNotifications(
  incidentId: string,
  statusPageId: string,
  update?: NotificationUpdate,
  subscriberId?: string,
) {
  try {
    // Fetch incident details
    const incident = await db.query.incidents.findFirst({
      where: eq(incidents.id, incidentId),
    });

    if (!incident) {
      console.warn(
        `[Incident Notifications] Incident not found: ${incidentId}`,
      );
      return {
        success: false,
        message: "Incident not found",
        sentCount: 0,
      };
    }

    // Check if notifications should be sent
    if (
      !(update ? update.deliverNotifications : incident.deliverNotifications)
    ) {
      return {
        success: true,
        message: "Notifications disabled for this incident",
        sentCount: 0,
      };
    }

    // Fetch status page details
    const statusPage = await db.query.statusPages.findFirst({
      where: eq(statusPages.id, statusPageId),
    });

    if (!statusPage) {
      console.warn(
        `[Incident Notifications] Status page not found: ${statusPageId}`,
      );
      return {
        success: false,
        message: "Status page not found",
        sentCount: 0,
      };
    }

    // Check if email subscriptions are enabled
    if (
      statusPage.status !== "published" ||
      !statusPage.allowEmailSubscribers
    ) {
      return {
        success: true,
        message: "Email subscriptions not enabled for this status page",
        sentCount: 0,
      };
    }

    // Get affected components
    const affectedComponentsRecords =
      await db.query.incidentComponents.findMany({
        where: eq(incidentComponents.incidentId, incidentId),
        with: {
          component: {
            columns: {
              name: true,
              showcase: true,
            },
          },
        },
      });

    const affectedComponents = affectedComponentsRecords.filter((record) => record.component?.showcase).map(
      (ic) => ic.component?.name || "Unknown Component",
    );

    // Get all verified, active subscribers for this status page
    // SECURITY: Filter out unsubscribed users (purgeAt != null)
    const recipients = await resolveSubscribers(
      statusPageId,
      incidentId,
      "email",
      subscriberId,
    );
    const subscribers = subscriberId
      ? recipients.filter((s) => s.id === subscriberId)
      : recipients;

    // Filter verified subscribers (have verifiedAt timestamp)
    const verifiedSubscribers = subscribers.filter(
      (s) => s.verifiedAt !== null && s.quarantinedAt === null,
    );

    if (verifiedSubscribers.length === 0) {
      return {
        success: true,
        message: "No verified subscribers to notify",
        sentCount: 0,
      };
    }

    // Construct notification URLs
    const baseUrl = emailAppUrl();
    const statusPageUrl = getPublicStatusPageUrl({
      subdomain: statusPage.subdomain,
      address: statusPage.address,
      customDomain: statusPage.customDomain,
      customDomainVerified: statusPage.customDomainVerified,
      appUrl: baseUrl,
      statusPageDomain: getEffectiveStatusPageDomain(),
    });

    // Build email parameters template (per-subscriber unsubscribe URL will be added when sending)
    const language = statusPage.language ?? "en";
    const t = getTranslations(language);

    const formatIncidentTimestamp = (date: Date | null) => {
      return date
        ? new Intl.DateTimeFormat(getLocaleForLanguage(language), {
            dateStyle: "long",
            timeStyle: "long", // "long" includes the time zone name; timeZoneName cannot be combined with timeStyle
            timeZone,
          }).format(date)
        : t.emailJustNow;
    };

    const incidentStatus = update?.status ?? incident.status;
    // A cancelled maintenance window resolves its post (there is no cancelled status) with resolvedAt equal to
    // its cancelledAt; subscribers are told it was cancelled, not that an incident was resolved.
    const cancelledAt =
      incidentStatus === "resolved" && incident.maintenanceWindowId && incident.resolvedAt
        ? (
            await db.query.maintenanceWindows.findFirst({
              where: eq(maintenanceWindows.id, incident.maintenanceWindowId),
              columns: { cancelledAt: true },
            })
          )?.cancelledAt
        : null;
    // Resolved by the cancel itself (same timestamp) before the occurrence started; cancelling a running
    // occurrence of a series ends it, which is the completed wording.
    const cancelled = Boolean(
      cancelledAt &&
        incident.resolvedAt?.getTime() === cancelledAt.getTime() &&
        incident.scheduledFor &&
        incident.scheduledFor > cancelledAt,
    );
    const timeZone = statusPageTimeZone(statusPage.timezone);
    const emailParamsTemplate = {
      statusPageName: publicStatusPageName(statusPage),
      logoUrl: statusPageEmailLogoUrl(statusPage.transactionalLogo),
      statusPageUrl,
      incidentUrl: `${statusPageUrl.replace(/\/+$/, "")}/incidents/${incident.id}`,
      scheduledWindow:
        incidentStatus === "scheduled" && incident.scheduledFor && incident.scheduledUntil
          ? formatMaintenanceWindow(getLocaleForLanguage(language), incident.scheduledFor, incident.scheduledUntil, timeZone)
          : undefined,
      incidentName: incident.name,
      // Maintenance in progress is stored as "monitoring"; the mail says what the status page shows.
      incidentStatus: cancelled
        ? "cancelled"
        : incident.scheduledFor && incidentStatus === "monitoring"
          ? "under_maintenance"
          : incidentStatus,
      // A window survives the scheduled -> monitoring -> resolved transitions, so it also marks maintenance in
      // progress and completed maintenance as maintenance, not an incident.
      maintenance: Boolean(incident.scheduledFor),
      incidentImpact: incident.impact,
      incidentDescription:
        (update ? update.body : incident.body) || t.emailNoDetails,
      affectedComponents,
      updateTimestamp: formatIncidentTimestamp(
        update?.createdAt ?? incident.createdAt,
      ),
      supportUrl: statusPage.supportUrl,
      language,
    };

    // Send emails to all subscribers
    const emailService = EmailService.getInstance();
    let successCount = 0;
    let failureCount = 0;

    // Signed links need SECRET_ENCRYPTION_KEY. A subscriber email without a working unsubscribe link (and
    // List-Unsubscribe header) must not be sent, so the delivery fails loudly until the key is configured.
    if (!process.env.SECRET_ENCRYPTION_KEY) {
      console.error(
        "[Incident Notifications] SECRET_ENCRYPTION_KEY is not set; subscriber emails need a signed unsubscribe link, so none were sent",
      );
      return {
        success: false,
        message: "SECRET_ENCRYPTION_KEY is not set; subscriber emails were not sent",
        sentCount: 0,
        failedCount: verifiedSubscribers.length,
      };
    }

    const sendPromises = verifiedSubscribers.map(async (subscriber) => {
      try {
        if (!subscriber.email) {
          console.warn(
            `[Incident Notifications] Subscriber ${subscriber.id} has no email address`,
          );
          return { success: false };
        }

        // Use per-subscriber unsubscribe token
        const unsubscribeToken = signUnsubscribeToken(subscriber.id);
        const unsubscribeUrl = `${baseUrl}/status/unsubscribe/${unsubscribeToken}`;

        const emailParams = {
          ...emailParamsTemplate,
          unsubscribeUrl,
        };

        // Render email using react-email template
        const emailContent = await renderIncidentNotificationEmail(emailParams);

        const result = await emailService.sendEmail({
          to: subscriber.email,
          subject: emailContent.subject,
          text: emailContent.text,
          html: emailContent.html,
          headers: {
            "List-Unsubscribe": `<${baseUrl}/api/status-pages/unsubscribe/${unsubscribeToken}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        });

        if (result.success) {
          return { success: true };
        } else {
          console.error(
            `[Incident Notifications] Failed to send email to ${subscriber.id}: ${result.error}`,
          );
          return { success: false };
        }
      } catch (error) {
        console.error(
          `[Incident Notifications] Error sending email to subscriber:`,
          error,
        );
        return { success: false };
      }
    });

    // Wait for all emails to be sent and count results
    const results = await Promise.allSettled(sendPromises);
    results.forEach((result) => {
      if (result.status === "fulfilled" && result.value?.success) {
        successCount++;
      } else {
        failureCount++;
      }
    });

    const message =
      failureCount === 0
        ? `Successfully sent ${successCount} notification emails`
        : `Sent ${successCount} emails successfully, ${failureCount} failed`;

    return {
      success: failureCount === 0,
      message,
      sentCount: successCount,
      failedCount: failureCount,
    };
  } catch (error) {
    console.error("[Incident Notifications] Fatal error:", error);
    return {
      success: false,
      message: `Failed to send incident notifications: ${
        error instanceof Error ? error.message : String(error)
      }`,
      sentCount: 0,
      error,
    };
  }
}
