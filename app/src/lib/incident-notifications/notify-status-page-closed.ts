import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { statusPageSubscribers, statusPages } from "@/db/schema";
import { emailAppUrl } from "@/emails/base-layout";
import { EmailService } from "@/lib/email-service";
import { deliverSlackText, escapeSlackText } from "@/lib/slack-delivery.service";
import { resolveWebhookSecret, signUnsubscribeToken } from "@/lib/subscriber-tokens";
import { deliverWebhook } from "@/lib/webhook-delivery.service";
import { db } from "@/utils/db";
import { publicStatusPageName } from "@/lib/status-pages/public-name";

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Sends one closing message to every active subscriber when a published page goes offline.
 * Best effort and single-shot: never throws, never retries, and logs counts only (no addresses or endpoints).
 * Unsubscribe links keep working because the subscriber rows survive unpublishing.
 * shortcut: English only, and not sent on delete (rows cascade away); localize/retain rows if needed.
 */
export async function notifyStatusPageClosed(statusPageId: string): Promise<void> {
  try {
    const page = await db.query.statusPages.findFirst({
      where: eq(statusPages.id, statusPageId),
      columns: { name: true, headline: true },
    });
    if (!page) return;
    const active = and(
      eq(statusPageSubscribers.statusPageId, statusPageId),
      isNotNull(statusPageSubscribers.verifiedAt),
      isNull(statusPageSubscribers.purgeAt),
      isNull(statusPageSubscribers.quarantinedAt),
    );
    const subscribers = await db.query.statusPageSubscribers.findMany({ where: active });
    if (subscribers.length === 0) return;

    const pageName = publicStatusPageName(page);
    const message = `The status page "${pageName}" is no longer published, so you will not receive further updates from it.`;
    const appUrl = emailAppUrl();
    let failed = 0;
    let left = 0;
    for (const subscriber of subscribers) {
      let ok = false;
      try {
        // A long list takes minutes to send: the page can be live again, and someone who unsubscribed meanwhile gets nothing more.
        if (await db.query.statusPages.findFirst({ where: and(eq(statusPages.id, statusPageId), eq(statusPages.status, "published")), columns: { id: true } })) {
          console.log("[Status page closed] Stopped: the page is published again");
          return;
        }
        if (!(await db.query.statusPageSubscribers.findFirst({ where: and(active, eq(statusPageSubscribers.id, subscriber.id)), columns: { id: true } }))) {
          left++;
          continue;
        }
      if (subscriber.mode === "slack" && subscriber.endpoint) {
        ok = (await deliverSlackText(subscriber.endpoint, escapeSlackText(message))).success;
      } else if (subscriber.mode === "webhook" && subscriber.endpoint) {
        const secret = resolveWebhookSecret(subscriber);
        ok = !!secret && (await deliverWebhook(
          subscriber.endpoint,
          { type: "status_page.unpublished", timestamp: new Date().toISOString(), statusPageId, message },
          secret,
        )).success;
      } else if (subscriber.mode === "email" && subscriber.email && process.env.SECRET_ENCRYPTION_KEY) {
        const token = signUnsubscribeToken(subscriber.id);
        const unsubscribeUrl = `${appUrl}/status/unsubscribe/${token}`;
        const result = await EmailService.getInstance().sendEmail({
          to: subscriber.email,
          subject: `${pageName} is no longer published`,
          text: `${message}\n\nUnsubscribe: ${unsubscribeUrl}`,
          html: `<p>${escapeHtml(message)}</p><p><a href="${unsubscribeUrl}">Unsubscribe</a></p>`,
          headers: {
            "List-Unsubscribe": `<${appUrl}/api/status-pages/unsubscribe/${token}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        });
        ok = result.success;
      }
      } catch (error) {
        // One bad row (for example an undecryptable secret) must not stop the rest.
        console.error("[Status page closed] Delivery error:", error instanceof Error ? error.message : String(error));
      }
      if (!ok) failed++;
    }
    console.log(`[Status page closed] Notified ${subscribers.length - failed - left} of ${subscribers.length} subscribers`);
  } catch (error) {
    console.error("[Status page closed] Error:", error instanceof Error ? error.message : String(error));
  }
}
