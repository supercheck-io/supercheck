import { scrubString } from '../../common/sentry-scrub';
import { trackInFlight } from '../../common/shutdown-intake';
import {
  Injectable,
  Logger,
  Inject,
  OnApplicationShutdown,
} from '@nestjs/common';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { eq, and, inArray, or, sql } from 'drizzle-orm';
import {
  closeSmtpTransport,
  sendMailToRecipients,
} from '../../common/utils/smtp-transport';
import * as schema from '../../db/schema';
import { DB_PROVIDER_TOKEN } from './db.service';
import { RedisService } from './redis.service';

/**
 * Hard Stop Notification Service
 *
 * Sends email notifications when executions are blocked due to
 * spending limit hard stops. Implements rate limiting to prevent
 * notification spam (max 1 email per hour per organization and spending cap).
 */
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );

@Injectable()
export class HardStopNotificationService implements OnApplicationShutdown {
  private readonly logger = new Logger(HardStopNotificationService.name);
  private readonly RATE_LIMIT_KEY_PREFIX = 'hard_stop_notification:';
  private readonly RATE_LIMIT_TTL_SECONDS = 3600; // 1 hour

  constructor(
    @Inject(DB_PROVIDER_TOKEN)
    private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly redisService: RedisService,
  ) {}

  // After the shutdown drain: in-flight runs still send their completion notifications.
  onApplicationShutdown(): void {
    closeSmtpTransport();
  }

  /**
   * Send a hard stop notification if not rate limited
   */
  async notify(
    organizationId: string,
    runId: string,
    blockReason: string,
  ): Promise<{ sent: boolean; reason?: string }> {
    // Counted in-flight so the shutdown drain waits for the email (and its Redis dedup write).
    return trackInFlight(() =>
      this.notifyUntracked(organizationId, runId, blockReason),
    );
  }

  private async notifyUntracked(
    organizationId: string,
    runId: string,
    blockReason: string,
  ): Promise<{ sent: boolean; reason?: string }> {
    const redis = this.redisService.getClient();
    // Keyed to the cap in the reason, so an owner who raises it and hits the new cap is told again.
    const cap = blockReason.match(/\$[\d.,]+ reached/)?.[0] ?? '';
    const rateLimitKey = `${this.RATE_LIMIT_KEY_PREFIX}${organizationId}:${cap}`;
    let claimed = false;
    try {
      // Claim the send atomically, so runs blocked at the same moment send one email between them.
      claimed =
        (await redis.set(
          rateLimitKey,
          '1',
          'EX',
          this.RATE_LIMIT_TTL_SECONDS,
          'NX',
        )) === 'OK';

      if (!claimed) {
        this.logger.debug(
          `[HardStop] Notification rate limited for org ${organizationId}`,
        );
        return { sent: false, reason: 'rate_limited' };
      }

      // Get organization details
      const org = await this.db.query.organization.findFirst({
        where: eq(schema.organization.id, organizationId),
      });

      if (!org) {
        return { sent: false, reason: 'organization_not_found' };
      }

      // Get admin emails
      const recipients = await this.getNotificationRecipients(organizationId);
      if (recipients.length === 0) {
        return { sent: false, reason: 'no_recipients' };
      }

      // Send email
      const sent = await this.sendHardStopEmail(
        recipients,
        org.name,
        blockReason,
        runId,
      );

      if (sent) {
        claimed = false; // keep the claim: it is the rate limit
        this.logger.log(
          `[HardStop] Notification sent to ${recipients.length} recipient(s) for org ${organizationId}`,
        );
      }

      return { sent };
    } catch (error) {
      this.logger.error(
        `[HardStop] Failed to send notification: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { sent: false, reason: 'error' };
    } finally {
      // Nothing was sent: release the claim so the next blocked run can try again.
      if (claimed) await redis.del(rateLimitKey).catch(() => undefined);
    }
  }

  /**
   * Get notification recipients for an organization
   */
  private async getNotificationRecipients(
    organizationId: string,
  ): Promise<string[]> {
    const recipients = new Set<string>();

    try {
      // Get custom notification emails from billing settings
      const settings = await this.db.query.billingSettings.findFirst({
        where: eq(schema.billingSettings.organizationId, organizationId),
      });

      if (settings?.notificationEmails) {
        // notificationEmails is now a jsonb array
        const emails = settings.notificationEmails;
        if (Array.isArray(emails)) {
          emails.forEach((email) => recipients.add(email));
        }
      }

      // Get org admins and owners, except suspended accounts (same rule as the app's usage emails)
      const adminMembers = await this.db
        .select({
          email: schema.user.email,
        })
        .from(schema.member)
        .innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
        .where(
          and(
            eq(schema.member.organizationId, organizationId),
            inArray(schema.member.role, ['org_owner', 'org_admin']),
            or(
              sql`${schema.user.banned} IS NOT TRUE`,
              sql`${schema.user.banExpires} <= now()`,
            ),
          ),
        );

      adminMembers.forEach((m) => {
        if (m.email) recipients.add(m.email);
      });
    } catch (error) {
      this.logger.warn(
        `[HardStop] Failed to fetch recipients: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return Array.from(recipients);
  }

  /**
   * Send hard stop notification email via SMTP
   */
  private async sendHardStopEmail(
    recipients: string[],
    organizationName: string,
    blockReason: string,
    runId: string,
  ): Promise<boolean> {
    try {
      const baseUrl =
        process.env.NEXT_PUBLIC_APP_URL ||
        process.env.APP_URL ||
        'https://supercheck.io';
      const billingUrl = `${baseUrl}/org-admin?tab=subscription`;

      const subject = `[Supercheck] Execution blocked: spending limit reached (${organizationName})`;

      const html = this.renderHardStopEmailHtml(
        organizationName,
        blockReason,
        runId,
        billingUrl,
      );

      const text = this.renderHardStopEmailText(
        organizationName,
        blockReason,
        runId,
        billingUrl,
      );

      const result = await sendMailToRecipients(recipients, {
        subject,
        html,
        text,
      });
      if (result.failedRecipients.length > 0) {
        this.logger.warn(
          `[HardStop] SMTP delivery failed for ${result.failedRecipients.length}/${recipients.length} recipient(s): ${scrubString(String(Object.values(result.errors)[0]))}`,
        );
      }
      return result.sentCount > 0;
    } catch (error) {
      this.logger.error(
        `[HardStop] SMTP delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /**
   * Render HTML email content for hard stop notification
   */
  private renderHardStopEmailHtml(
    organizationName: string,
    blockReason: string,
    runId: string,
    billingUrl: string,
  ): string {
    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Execution Blocked</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <div style="background: linear-gradient(135deg, #ef4444 0%, #dc2626 100%); padding: 20px; border-radius: 8px 8px 0 0;">
    <h1 style="color: white; margin: 0; font-size: 24px;">Execution Blocked</h1>
    <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0;">Spending Limit Reached</p>
  </div>
  
  <div style="background: #fff; border: 1px solid #e5e7eb; border-top: none; padding: 24px; border-radius: 0 0 8px 8px;">
    <p style="margin-top: 0;">Hi,</p>
    
    <p>A test execution was blocked because your organization <strong>${escapeHtml(organizationName)}</strong> has reached its monthly spending limit with hard stop enabled.</p>
    
    <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 16px; margin: 20px 0;">
      <p style="margin: 0; font-weight: 600; color: #991b1b;">Block Reason:</p>
      <p style="margin: 8px 0 0; color: #991b1b;">${escapeHtml(blockReason)}</p>
    </div>
    
    <p><strong>Run ID:</strong> <code style="background: #f3f4f6; padding: 2px 6px; border-radius: 4px; font-size: 14px;">${runId}</code></p>
    
    <h3 style="margin-top: 24px;">What You Can Do:</h3>
    <ul style="padding-left: 20px;">
      <li>The organization owner can raise the monthly spending limit or turn off hard stop (runs continue with overage charges)</li>
      <li>Usage resets at the start of the next billing period</li>
    </ul>
    
    <div style="margin-top: 24px;">
      <a href="${billingUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: 500;">Manage Billing Settings</a>
    </div>
    
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;">
    
    <p style="color: #6b7280; font-size: 14px; margin-bottom: 0;">
      This is an automated notification from Supercheck. You're receiving this because you're an admin of ${escapeHtml(organizationName)}.
    </p>
  </div>
</body>
</html>`;
  }

  /**
   * Render plain text email content for hard stop notification
   */
  private renderHardStopEmailText(
    organizationName: string,
    blockReason: string,
    runId: string,
    billingUrl: string,
  ): string {
    return `
EXECUTION BLOCKED - SPENDING LIMIT REACHED

Hi,

A test execution was blocked because your organization "${organizationName}" has reached its monthly spending limit with hard stop enabled.

BLOCK REASON:
${blockReason}

Run ID: ${runId}

WHAT YOU CAN DO:
- The organization owner can raise the monthly spending limit or turn off hard stop (runs continue with overage charges)
- Usage resets at the start of the next billing period

Manage Billing Settings: ${billingUrl}

---
This is an automated notification from Supercheck.
You're receiving this because you're an admin of ${organizationName}.
`;
  }
}
