import { resolveSubscribers } from "./resolve-subscribers";
import type { NotificationUpdate } from "./notification-update";
import { db } from "@/utils/db";
import {
  incidents,
  statusPages,
  statusPageSubscribers,
  incidentComponents,
} from "@/db/schema";
import { eq } from "drizzle-orm";
import {
  deliverSlackMessage,
  shouldQuarantine,
  type SlackIncidentEvent,
} from "@/lib/slack-delivery.service";
import { getPublicStatusPageUrl } from "@/lib/domain-utils";
import { getEffectiveStatusPageDomain } from "@/lib/status-page-domain";
import { publicStatusPageName } from "@/lib/status-pages/public-name";

/**
 * Send Slack notifications to all verified Slack subscribers
 * This is called after an incident is created or updated
 */
export async function sendSlackNotifications(
  incidentId: string,
  statusPageId: string,
  update?: NotificationUpdate,
  subscriberId?: string,
  isCreation = false,
  // Only the settled (final) attempt counts toward quarantine; earlier ones are retried.
  finalAttempt = true,
) {
  try {
    console.log(
      `[Slack Notifications] Sending notifications for incident ${incidentId} on status page ${statusPageId}`,
    );

    // Fetch incident details
    const incident = await db.query.incidents.findFirst({
      where: eq(incidents.id, incidentId),
    });

    if (!incident) {
      console.warn(`[Slack Notifications] Incident not found: ${incidentId}`);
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
      console.log(
        `[Slack Notifications] Notifications disabled for incident ${incidentId}`,
      );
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
        `[Slack Notifications] Status page not found: ${statusPageId}`,
      );
      return {
        success: false,
        message: "Status page not found",
        sentCount: 0,
      };
    }

    // Check if Slack subscriptions are enabled
    if (
      statusPage.status !== "published" ||
      !statusPage.allowSlackSubscribers
    ) {
      console.log(
        `[Slack Notifications] Slack subscriptions disabled for status page ${statusPageId}`,
      );
      return {
        success: true,
        message: "Slack subscriptions not enabled for this status page",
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

    // Get all verified Slack subscribers for this status page
    const recipients = await resolveSubscribers(
      statusPageId,
      incidentId,
      "slack",
      subscriberId,
    );
    const subscribers = subscriberId
      ? recipients.filter((s) => s.id === subscriberId)
      : recipients;

    // Filter verified subscribers and those not quarantined
    const activeSubscribers = subscribers.filter(
      (s) =>
        s.verifiedAt !== null && s.quarantinedAt === null && s.purgeAt === null,
    );

    if (activeSubscribers.length === 0) {
      console.log(
        `[Slack Notifications] No active Slack subscribers for status page ${statusPageId}`,
      );
      return {
        success: true,
        message: "No active Slack subscribers to notify",
        sentCount: 0,
      };
    }

    console.log(
      `[Slack Notifications] Found ${activeSubscribers.length} active subscribers`,
    );

    // Construct notification URLs
    const baseUrl =
      process.env.NEXT_PUBLIC_APP_URL ||
      process.env.APP_URL ||
      "http://localhost:3000";
    const statusPageUrl = getPublicStatusPageUrl({
      subdomain: statusPage.subdomain,
      address: statusPage.address,
      customDomain: statusPage.customDomain,
      customDomainVerified: statusPage.customDomainVerified,
      appUrl: baseUrl,
      statusPageDomain: getEffectiveStatusPageDomain(),
    });

    // Prepare Slack event payload
    const slackEvent: SlackIncidentEvent = {
      type:
        (update?.status ?? incident.status) === "resolved"
          ? "incident.resolved"
          : !update || isCreation
            ? "incident.created"
            : "incident.updated",
      timestamp: (
        update?.createdAt ??
        incident.createdAt ??
        new Date()
      ).toISOString(),
      ...(update ? { incident_update_id: update.id } : {}),
      statusPageId,
      statusPageName: publicStatusPageName(statusPage),
      statusPageUrl,
      incident: {
        id: incident.id,
        name: incident.name,
        status: update?.status ?? incident.status,
        impact: incident.impact,
        body:
          (update ? update.body : incident.body) ||
          "No additional details provided.",
      },
      affectedComponents,
    };

    // Send Slack messages to all active subscribers
    let successCount = 0;
    let failureCount = 0;

    const deliveryPromises = activeSubscribers.map(async (subscriber) => {
      try {
        if (!subscriber.endpoint) {
          console.warn(
            `[Slack Notifications] Subscriber ${subscriber.id} missing webhook URL`,
          );
          failureCount++;
          return;
        }

        console.log(
          `[Slack Notifications] Delivering Slack message to ${subscriber.id}`,
        );

        const result = await deliverSlackMessage(
          subscriber.endpoint,
          slackEvent,
        );

        if (result.success) {
          console.log(
            `[Slack Notifications] Slack message delivered successfully to ${subscriber.id}`,
          );
          successCount++;

          // Update last attempt timestamp
          await db
            .update(statusPageSubscribers)
            .set({
              webhookLastAttemptAt: new Date(),
              webhookFailures: 0, // Reset failure count on success
              updatedAt: new Date(),
            })
            .where(eq(statusPageSubscribers.id, subscriber.id));
        } else {
          console.error(
            `[Slack Notifications] Failed to deliver Slack message to ${subscriber.id}: ${result.error}`,
          );
          failureCount++;

          // Track failure and quarantine if threshold exceeded
          const newFailureCount =
            (subscriber.webhookFailures || 0) + (finalAttempt ? 1 : 0);
          const updates: Record<string, unknown> = {
            webhookLastAttemptAt: new Date(),
            ...(finalAttempt ? { webhookFailures: newFailureCount } : {}),
            webhookLastError: result.error,
            updatedAt: new Date(),
          };

          if (finalAttempt && shouldQuarantine(newFailureCount)) {
            console.warn(
              `[Slack Notifications] Quarantining subscriber ${subscriber.id} after ${newFailureCount} failures`,
            );
            updates.quarantinedAt = new Date();
          }

          await db
            .update(statusPageSubscribers)
            .set(updates)
            .where(eq(statusPageSubscribers.id, subscriber.id));
        }
      } catch (error) {
        console.error(
          `[Slack Notifications] Error delivering Slack message to subscriber:`,
          error,
        );
        failureCount++;
      }
    });

    // Wait for all Slack messages to be delivered
    await Promise.allSettled(deliveryPromises);

    const message =
      failureCount === 0
        ? `Successfully sent ${successCount} Slack notifications`
        : `Sent ${successCount} Slack messages successfully, ${failureCount} failed`;

    console.log(`[Slack Notifications] ${message}`);

    return {
      success: failureCount === 0,
      message,
      sentCount: successCount,
      failedCount: failureCount,
    };
  } catch (error) {
    console.error("[Slack Notifications] Fatal error:", error);
    return {
      success: false,
      message: `Failed to send Slack notifications: ${
        error instanceof Error ? error.message : String(error)
      }`,
      sentCount: 0,
      error,
    };
  }
}
