/**
 * Usage Notification Service
 * 
 * Handles sending usage-related notifications to organization admins:
 * - Usage threshold alerts (50%, 80%, 90%, 100%)
 * - Spending limit warnings
 * - Billing period reset notifications
 */

import { db } from "@/utils/db";
import { 
  organization, 
  member, 
  usageNotifications
} from "@/db/schema";
import { user } from "@/db/schema/auth";
import { eq, and, inArray, or, sql } from "drizzle-orm";
import { EmailService } from "@/lib/email-service";
import { renderUsageNotificationEmail } from "@/lib/email-renderer";
import { billingSettingsService } from "./billing-settings.service";
import { polarUsageService } from "./polar-usage.service";
import { isPolarEnabled } from "@/lib/feature-flags";
import { getActiveTrial } from "@/lib/execution/trial-limits";
import { emailAppUrl, formatEmailTime } from "@/emails/base-layout";

type NotificationType = 
  | "usage_50_percent"
  | "usage_80_percent"
  | "usage_90_percent"
  | "usage_100_percent"
  | "spending_limit_warning"
  | "spending_limit_reached";

type ResourceType =
  | "playwright"
  | "k6"
  | "ai"
  | "sre"
  | "combined"
  | "spending";
type NotificationThresholdKey =
  | "50"
  | "80"
  | "90"
  | "100"
  | "spending_warning"
  | "spending_limit"
  | "spending_90";

interface NotificationResult {
  sent: boolean;
  notificationId?: string;
  error?: string;
  recipients?: string[];
}

/** Largest amount the history columns (numeric(10, 4)) hold. The email itself always names the real amount. */
const MAX_HISTORY_AMOUNT = 999_999.9999;

class UsageNotificationService {
  private emailService = EmailService.getInstance();

  /**
   * Check and send usage notifications for an organization
   * Should be called after each usage update
   */
  async checkAndNotify(organizationId: string): Promise<NotificationResult[]> {
    if (!isPolarEnabled()) {
      return []; // No notifications in self-hosted mode
    }

    const results: NotificationResult[] = [];

    try {
      // Get organization details
      const org = await db.query.organization.findFirst({
        where: eq(organization.id, organizationId),
      });

      if (!org) {
        return [{ sent: false, error: "Organization not found" }];
      }

      // A lapsed organization (no paid access, no active trial) has no
      // allowances to warn about; its UI shows the subscription as ended.
      const { subscriptionService } = await import("./subscription-service");
      if (!(await subscriptionService.hasActiveSubscription(organizationId)) && !(await getActiveTrial(organizationId))) {
        return [];
      }

      // Get billing settings
      const settings = await billingSettingsService.getSettings(organizationId);

      // Get usage metrics
      const metrics = await polarUsageService.getUsageMetrics(organizationId);

      // Check Playwright usage thresholds
      const playwrightResult = await this.checkResourceThreshold(
        organizationId,
        org.name,
        "playwright",
        metrics.playwrightMinutes.used,
        metrics.playwrightMinutes.included,
        metrics.playwrightMinutes.percentage,
        settings,
        org.usagePeriodStart,
        org.usagePeriodEnd
      );
      if (playwrightResult) results.push(playwrightResult);

      // Check K6 usage thresholds
      const k6Result = await this.checkResourceThreshold(
        organizationId,
        org.name,
        "k6",
        metrics.k6VuMinutes.used,
        metrics.k6VuMinutes.included,
        metrics.k6VuMinutes.percentage,
        settings,
        org.usagePeriodStart,
        org.usagePeriodEnd
      );
      if (k6Result) results.push(k6Result);

      // Check AI credit thresholds
      const aiResult = await this.checkResourceThreshold(
        organizationId,
        org.name,
        "ai",
        metrics.aiCredits.used,
        metrics.aiCredits.included,
        metrics.aiCredits.percentage,
        settings,
        org.usagePeriodStart,
        org.usagePeriodEnd
      );
      if (aiResult) results.push(aiResult);

      const sreResult = await this.checkResourceThreshold(
        organizationId,
        org.name,
        "sre",
        metrics.sreInvestigations.used,
        metrics.sreInvestigations.included,
        metrics.sreInvestigations.percentage,
        settings,
        org.usagePeriodStart,
        org.usagePeriodEnd
      );
      if (sreResult) results.push(sreResult);

      // Check the enforced cap: the owner's custom cap or the plan default.
      const cap = await billingSettingsService.getEffectiveSpendingLimit(organizationId);
      if (cap.enabled && cap.limitCents) {
        const spendingResult = await this.checkSpendingThreshold(
          organizationId,
          org.name,
          metrics.totalOverageCostCents,
          cap.limitCents,
          cap.hardStop,
          settings,
          org.usagePeriodStart,
          org.usagePeriodEnd
        );
        if (spendingResult) results.push(spendingResult);
      }

      return results;
    } catch (error) {
      console.error("[UsageNotification] Error checking notifications:", error);
      return [{ sent: false, error: error instanceof Error ? error.message : "Unknown error" }];
    }
  }

  /**
   * Check resource usage threshold and send notification if needed
   */
  private async checkResourceThreshold(
    organizationId: string,
    organizationName: string,
    resourceType: "playwright" | "k6" | "ai" | "sre",
    used: number,
    limit: number,
    percentage: number,
    settings: Awaited<ReturnType<typeof billingSettingsService.getSettings>>,
    periodStart: Date | null,
    periodEnd: Date | null
  ): Promise<NotificationResult | null> {
    // Determine which threshold was crossed
    let notificationType: NotificationType | null = null;
    let thresholdKey: "50" | "80" | "90" | "100" | null = null;

    if (percentage >= 100 && settings.notifyAt100Percent) {
      notificationType = "usage_100_percent";
      thresholdKey = "100";
    } else if (percentage >= 90 && settings.notifyAt90Percent) {
      notificationType = "usage_90_percent";
      thresholdKey = "90";
    } else if (percentage >= 80 && settings.notifyAt80Percent) {
      notificationType = "usage_80_percent";
      thresholdKey = "80";
    } else if (percentage >= 50 && settings.notifyAt50Percent) {
      notificationType = "usage_50_percent";
      thresholdKey = "50";
    }

    if (!notificationType || !thresholdKey) {
      return null;
    }

    // Check if notification already sent this period
    const alreadySent = await billingSettingsService.hasNotificationBeenSent(
      organizationId,
      thresholdKey,
      resourceType
    );

    if (alreadySent) {
      return null;
    }

    // Send notification
    return this.sendNotification(
      organizationId,
      organizationName,
      notificationType,
      resourceType,
      used,
      limit,
      percentage,
      periodStart,
      periodEnd,
      settings.notificationEmails
    );
  }

  /**
   * Check spending threshold and send notification if needed
   * 
   * PROACTIVE WARNINGS: When hard-stop is enabled, we send additional warnings
   * at 90% threshold to give users advance notice before their executions are blocked.
   */
  private async checkSpendingThreshold(
    organizationId: string,
    organizationName: string,
    currentSpendingCents: number,
    limitCents: number,
    hardStop: boolean,
    settings: Awaited<ReturnType<typeof billingSettingsService.getSettings>>,
    periodStart: Date | null,
    periodEnd: Date | null
  ): Promise<NotificationResult | null> {
    const percentage = Math.floor((currentSpendingCents * 100) / limitCents);

    let notificationType: NotificationType | null = null;
    let thresholdKey: "spending_warning" | "spending_limit" | "spending_90" | null = null;

    if (percentage >= 100) {
      notificationType = "spending_limit_reached";
      thresholdKey = "spending_limit";
    } else if (percentage >= 90 && hardStop && settings.notifyAt90Percent) {
      // PROACTIVE WARNING: Alert at 90% when hard-stop is enabled
      // This gives users advance notice before their executions get blocked
      notificationType = "spending_limit_warning";
      thresholdKey = "spending_90";
    } else if (percentage >= 80 && settings.notifyAt80Percent) {
      notificationType = "spending_limit_warning";
      thresholdKey = "spending_warning";
    }

    if (!notificationType || !thresholdKey) {
      return null;
    }

    // Check if notification already sent this period
    const alreadySent = await billingSettingsService.hasNotificationBeenSent(
      organizationId,
      thresholdKey,
      undefined,
      limitCents,
    );

    if (alreadySent) {
      return null;
    }

    // Send notification
    return this.sendNotification(
      organizationId,
      organizationName,
      notificationType,
      "spending",
      currentSpendingCents / 100, // Convert to dollars for display
      limitCents / 100,
      percentage,
      periodStart,
      periodEnd,
      settings.notificationEmails,
      currentSpendingCents / 100,
      limitCents / 100,
      thresholdKey,
      hardStop,
    );
  }

  /**
   * Send a usage notification email
   */
  private async sendNotification(
    organizationId: string,
    organizationName: string,
    notificationType: NotificationType,
    resourceType: ResourceType,
    usageAmount: number,
    usageLimit: number,
    usagePercentage: number,
    periodStart: Date | null,
    periodEnd: Date | null,
    customEmails: string[],
    currentSpendingDollars?: number,
    spendingLimitDollars?: number,
    notificationThresholdKey?: NotificationThresholdKey,
    hardStop?: boolean,
  ): Promise<NotificationResult> {
    try {
      // Get recipients
      const recipients = await this.getNotificationRecipients(organizationId, customEmails);

      if (recipients.length === 0) {
        return { sent: false, error: "No recipients found" };
      }

      // Build billing page URL
      const billingPageUrl = `${emailAppUrl()}/org-admin?tab=subscription`;

      // Format period end date
      const periodEndDate = periodEnd ? formatEmailTime(periodEnd) : undefined;

      // Render email
      const emailContent = await renderUsageNotificationEmail({
        organizationName,
        notificationType,
        resourceType,
        usageAmount,
        usageLimit,
        usagePercentage,
        currentSpendingDollars,
        spendingLimitDollars,
        hardStop,
        billingPageUrl,
        periodEndDate,
      });

      // Send to all recipients
      const sendResults = await Promise.all(
        recipients.map(async (email) => {
          const result = await this.emailService.sendEmail({
            to: email,
            subject: emailContent.subject,
            html: emailContent.html,
            text: emailContent.text,
          });
          return { email, success: result.success, error: result.error };
        })
      );

      const successCount = sendResults.filter((r) => r.success).length;
      const failedEmails = sendResults.filter((r) => !r.success).map((r) => r.email);

      // Remember it before writing the history: a failed history entry must not send the same email on every scan.
      const thresholdKey =
        notificationThresholdKey ?? this.getThresholdKey(notificationType);
      if (thresholdKey && successCount > 0) {
        await billingSettingsService.markNotificationSent(
          organizationId,
          thresholdKey,
          resourceType === "playwright" ||
            resourceType === "k6" ||
            resourceType === "ai" ||
            resourceType === "sre"
            ? resourceType
            : undefined,
          periodStart,
          spendingLimitDollars === undefined ? undefined : Math.round(spendingLimitDollars * 100),
        );
      }

      // Record notification in database
      const [notification] = await db.insert(usageNotifications).values({
        organizationId,
        notificationType,
        resourceType,
        usageAmount: Math.min(usageAmount, MAX_HISTORY_AMOUNT).toString(),
        usageLimit: Math.min(usageLimit, MAX_HISTORY_AMOUNT).toString(),
        usagePercentage,
        currentSpendingCents: currentSpendingDollars ? Math.round(currentSpendingDollars * 100) : null,
        spendingLimitCents: spendingLimitDollars ? Math.round(spendingLimitDollars * 100) : null,
        sentTo: recipients,
        deliveryStatus: successCount > 0 ? "sent" : "failed",
        deliveryError: failedEmails.length > 0 ? `Failed for: ${failedEmails.join(", ")}` : null,
        billingPeriodStart: periodStart || new Date(),
        billingPeriodEnd: periodEnd || new Date(),
        sentAt: new Date(),
      }).returning();

      console.log(
        `[UsageNotification] Sent ${notificationType} notification to ${successCount}/${recipients.length} recipients for org ${organizationId}`
      );

      return {
        sent: successCount > 0,
        notificationId: notification.id,
        recipients,
        error: failedEmails.length > 0 ? `Failed for: ${failedEmails.join(", ")}` : undefined,
      };
    } catch (error) {
      console.error("[UsageNotification] Failed to send notification:", error);
      return {
        sent: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }

  /**
   * Get notification recipients for an organization
   */
  private async getNotificationRecipients(
    organizationId: string,
    customEmails: string[]
  ): Promise<string[]> {
    const recipients = new Set<string>();

    // Add custom emails if specified
    if (customEmails && customEmails.length > 0) {
      customEmails.forEach((email) => recipients.add(email));
    }

    // Always include org admins and owners, except suspended accounts: they can no longer see the organization.
    const adminMembers = await db
      .select({
        email: user.email,
      })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(
        and(
          eq(member.organizationId, organizationId),
          inArray(member.role, ["org_owner", "org_admin"]),
          or(sql`${user.banned} IS NOT TRUE`, sql`${user.banExpires} <= now()`)
        )
      );

    adminMembers.forEach((m) => {
      if (m.email) recipients.add(m.email);
    });

    return Array.from(recipients);
  }

  /**
   * Get threshold key for tracking sent notifications
   */
  private getThresholdKey(
    notificationType: NotificationType
  ): NotificationThresholdKey | null {
    if (notificationType === "spending_limit_warning") return "spending_warning";
    if (notificationType === "spending_limit_reached") return "spending_limit";

    const percentageMatch = notificationType.match(/usage_(\d+)_percent/);
    if (percentageMatch) {
      return percentageMatch[1] as "50" | "80" | "90" | "100";
    }

    return null;
  }

  /**
   * Get notification history for an organization
   */
  async getNotificationHistory(
    organizationId: string,
    options?: { limit?: number; offset?: number }
  ) {
    return db.query.usageNotifications.findMany({
      where: eq(usageNotifications.organizationId, organizationId),
      limit: options?.limit || 50,
      offset: options?.offset || 0,
      orderBy: (notifications, { desc }) => [desc(notifications.createdAt)],
    });
  }
}

// Export singleton instance
export const usageNotificationService = new UsageNotificationService();
