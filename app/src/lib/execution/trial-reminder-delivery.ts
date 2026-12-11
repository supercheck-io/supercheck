import { EmailService } from "@/lib/email-service";
import { renderTrialNotificationEmail } from "@/lib/email-renderer";
import type { TrialNotificationKind } from "@/emails";
import type { DeliverTrialReminder } from "./trial-lifecycle";

/** Public app origin; trial emails go to inboxes, so a relative link is never acceptable. */
const trialAppUrl = (env: NodeJS.ProcessEnv) =>
  (env.NEXT_PUBLIC_APP_URL || env.BETTER_AUTH_URL || "https://app.supercheck.io").replace(/\/+$/, "");

/** Where the reminder sends people to choose a plan. */
export function trialSubscribeUrl(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${trialAppUrl(env)}/subscribe`;
}

const DAY3_TIP_DOCS_URL = "https://supercheck.io/docs/app/monitor#synthetic-monitor";

/** Where each email's button goes: onboarding emails teach, the rest ask for a plan. */
function trialCtaUrl(kind: TrialNotificationKind): string | undefined {
  if (kind === "welcome") return `${trialAppUrl(process.env)}/monitors/create`;
  if (kind === "day3Tip") return DAY3_TIP_DOCS_URL;
  return undefined;
}

/**
 * Renders and sends one trial reminder to the organization owners. Resolves
 * true if it reached at least one owner, so a failed send is retried later.
 */
export const deliverTrialReminder: DeliverTrialReminder = async (delivery) => {
  const email = await renderTrialNotificationEmail({
    organizationName: delivery.organizationName,
    kind: delivery.kind,
    daysRemaining: delivery.daysRemaining,
    browserMinutes: delivery.browserMinutes,
    subscribeUrl: trialSubscribeUrl(),
    ctaUrl: trialCtaUrl(delivery.kind),
    manageBillingUrl: `${trialAppUrl(process.env)}/org-admin?tab=subscription`,
  });
  const result = await EmailService.getInstance().sendEmailToMultiple({
    recipients: delivery.recipients,
    subject: email.subject,
    text: email.text,
    html: email.html,
  });
  return result.sentCount > 0;
};
