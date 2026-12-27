import { EmailService } from "@/lib/email-service";
import { renderTrialNotificationEmail } from "@/lib/email-renderer";
import type { TrialNotificationKind } from "@/emails";
import { trialEndStopsPaging } from "@/lib/on-call/plan";
import { signEmailOptOutToken } from "@/lib/subscriber-tokens";
import type { DeliverTrialReminder, TrialReminderDelivery } from "./trial-lifecycle";

/** Public app origin; trial emails go to inboxes, so a relative link is never acceptable. */
const trialAppUrl = (env: NodeJS.ProcessEnv) =>
  (env.NEXT_PUBLIC_APP_URL || env.BETTER_AUTH_URL || "https://app.supercheck.io").replace(/\/+$/, "");

/** Where the reminder sends people to choose a plan. */
export function trialSubscribeUrl(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${trialAppUrl(env)}/subscribe`;
}

export const SUPPORT_REPLY_TO = "hello@supercheck.io";

const DAY3_TIP_DOCS_URL = "https://supercheck.io/docs/app/monitor#synthetic-monitor";

/** Where each email's button goes: setup for accounts that still need it, the plan page (undefined) otherwise. */
function trialCtaUrl(kind: TrialNotificationKind, isEmpty: boolean): string | undefined {
  // /setup survives sign-in (safe-next-path); /monitors/create without a type does not.
  if (kind === "welcome" || (kind === "ending" && isEmpty)) return `${trialAppUrl(process.env)}/setup`;
  if (kind === "day3Tip") return DAY3_TIP_DOCS_URL;
  return undefined;
}

/** Renders and sends one trial reminder to the organization owners. Not done only when a send failed and reached nobody. */
export const deliverTrialReminder: DeliverTrialReminder = async (delivery) => {
  if (delivery.optOutUserIds) return deliverWithUnsubscribe(delivery, delivery.optOutUserIds);
  const email = await renderReminder(delivery);
  const result = await EmailService.getInstance().sendEmailToMultiple({
    recipients: delivery.recipients,
    subject: email.subject,
    text: email.text,
    html: email.html,
    // This one asks for a reply.
    ...(delivery.kind === "ended" && delivery.isEmpty ? { replyTo: SUPPORT_REPLY_TO } : {}),
  });
  // Skipped (undeliverable) addresses are not failures: retrying them forever would hold up real ones. Neither is a
  // send that may have gone out: a server that drops every connection late would get the same email each run.
  return {
    done: result.sentCount > 0 || result.failedAddresses.length === 0 || result.maybeDelivered === true,
    serverFailed: result.serverFailed === true,
  };
};

/** One message per person, each with their own unsubscribe link and one-click header. */
async function deliverWithUnsubscribe(delivery: TrialReminderDelivery, userIds: Record<string, string>) {
  const appUrl = trialAppUrl(process.env);
  const results = [];
  for (const to of delivery.recipients) {
    const token = signEmailOptOutToken(userIds[to]);
    const email = await renderReminder(delivery, `${appUrl}/email/unsubscribe/${token}`);
    const result = await EmailService.getInstance().sendEmail({
      to,
      subject: email.subject,
      text: email.text,
      html: email.html,
      replyTo: SUPPORT_REPLY_TO,
      headers: {
        "List-Unsubscribe": `<${appUrl}/api/email/unsubscribe/${token}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    });
    results.push(result);
    // The others would only wait for the same failure.
    if (result.serverFailed) break;
  }
  // As above: handled when someone got it or may have, or when nothing failed.
  return {
    done: results.some((result) => (result.success ? !result.skipped : !result.notDelivered)) || results.every((result) => result.success),
    serverFailed: results.some((result) => result.serverFailed === true),
  };
}

/** A failed lookup only leaves the sentence out: the reminder must still go out. */
async function pagingStops({ kind, organizationId }: TrialReminderDelivery) {
  if (kind !== "ending") return false;
  try {
    return await trialEndStopsPaging(organizationId);
  } catch (error) {
    console.error(`On-call lookup for the trial email of org ${organizationId} failed:`, error instanceof Error ? error.name : "unknown error");
    return false;
  }
}

async function renderReminder(delivery: TrialReminderDelivery, unsubscribeUrl?: string) {
  return renderTrialNotificationEmail({
    pagingStops: await pagingStops(delivery),
    organizationName: delivery.organizationName,
    kind: delivery.kind,
    daysRemaining: delivery.daysRemaining,
    browserMinutes: delivery.browserMinutes,
    monitorCount: delivery.monitorCount,
    statusPageCount: delivery.statusPageCount,
    isEmpty: delivery.isEmpty,
    subscribeUrl: trialSubscribeUrl(),
    ctaUrl: trialCtaUrl(delivery.kind, delivery.isEmpty),
    manageBillingUrl: `${trialAppUrl(process.env)}/org-admin?tab=subscription`,
    unsubscribeUrl,
  });
}
