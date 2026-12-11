import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, EmailButton, ManageBillingLink } from "./base-layout";
// The JSON catalog, not trial-limits: that module loads the database client into every email render.
import catalog from "@/lib/billing/plan-catalog.json";

export type TrialNotificationKind = "welcome" | "day3Tip" | "ending" | "ended" | "browserHalf" | "browserFull";

/** Onboarding emails teach the product; they carry no billing footer. */
const isOnboarding = (kind: TrialNotificationKind) => kind === "welcome" || kind === "day3Tip";

interface TrialNotificationEmailProps {
  organizationName: string;
  kind: TrialNotificationKind;
  daysRemaining: number;
  /** Browser-minute allowance, named in the usage emails. */
  browserMinutes?: number;
  subscribeUrl: string;
  /** Where the button goes when it is not the plan page (welcome and tip emails). */
  ctaUrl?: string;
  /** Billing page; adds a "Manage billing" footer link. */
  manageBillingUrl?: string;
}

const COPY: Record<
  TrialNotificationKind,
  (days: number, minutes: number) => {
    title: string;
    heading: string;
    body: string;
    cta: string;
  }
> = {
  welcome: () => ({
    title: "Get your first monitor running in 5 minutes",
    heading: `Your ${catalog.trial.durationDays}-day trial has started`,
    body: "Create a monitor for your website or API and Supercheck starts checking it right away. It takes about 5 minutes. When you are ready, add a Playwright test to check a full user journey.",
    cta: "Create your first monitor",
  }),
  day3Tip: () => ({
    title: "Tip: run a Playwright test as a monitor",
    heading: "Turn a Playwright test into a monitor",
    body: "If you have a Playwright test, save it in Supercheck and create a synthetic monitor from it. It runs on a schedule and alerts you when a login, signup or checkout breaks.",
    cta: "See how synthetic monitors work",
  }),
  ending: (days) => {
    const left = `${days} ${days === 1 ? "day" : "days"}`;
    return {
      title: `Your trial ends in ${left}`,
      heading: `Your free trial ends in ${left}`,
      body: "Subscribe to keep your monitors running and your status pages online. If the trial ends first, your monitors are paused and your status pages are archived. Nothing is deleted, and subscribing restores them.",
      cta: "Keep everything running",
    };
  },
  ended: () => ({
    title: "Your trial has ended",
    heading: "Your free trial has ended",
    body: `Your monitors are paused and your status pages are archived. Nothing was deleted: your tests, monitors and status pages are kept, and check details from the last ${catalog.trial.retention.dataRetentionDays} days. Choose a plan and your monitors and status pages are restored automatically.`,
    cta: "Restore my setup",
  }),
  browserHalf: (_days, minutes) => ({
    title: "Half of your trial browser minutes are used",
    heading: "You have used 50% of your trial browser minutes",
    body: `Your trial includes ${minutes.toLocaleString("en-US")} browser minutes for Playwright tests and synthetic monitors, and half are used. Browser checks keep running until the allowance is used up. Choose a plan for a larger monthly allowance.`,
    cta: "Choose a plan",
  }),
  browserFull: (_days, minutes) => ({
    title: "Your trial browser minutes are used up",
    heading: "You have used 100% of your trial browser minutes",
    body: `All ${minutes.toLocaleString("en-US")} browser minutes in your trial are used, so Playwright tests and synthetic monitors no longer run. Your other monitors keep running. Choose a plan to run browser checks again.`,
    cta: "Choose a plan",
  }),
};

export function trialNotificationSubject(
  kind: TrialNotificationKind,
  organizationName: string,
  daysRemaining: number,
  browserMinutes = 0,
): string {
  const { title } = COPY[kind](daysRemaining, browserMinutes);
  return `[Supercheck] ${title}: ${organizationName}`;
}

export const TrialNotificationEmail = ({
  organizationName = "Acme Corp",
  kind = "welcome",
  daysRemaining = 30,
  browserMinutes = 1000,
  subscribeUrl = "https://app.supercheck.io/subscribe",
  ctaUrl,
  manageBillingUrl,
}: TrialNotificationEmailProps) => {
  const copy = COPY[kind](daysRemaining, browserMinutes);
  return (
    <BaseLayout
      preview={copy.heading}
      title="Free trial"
      reason={isOnboarding(kind) ? "You received this because you started a free trial for this organization." : "You received this because you manage billing for this organization."}
      footer={isOnboarding(kind) ? undefined : <ManageBillingLink href={manageBillingUrl} />}
    >
      <Section style={contentSection}>
        <Text style={heading}>{copy.heading}</Text>
        <Text style={paragraph}>
          <strong>{organizationName}</strong>
        </Text>
        <Text style={paragraph}>{copy.body}</Text>
        <Section style={buttonContainer}>
          <EmailButton href={ctaUrl ?? subscribeUrl}>{copy.cta}</EmailButton>
        </Section>
      </Section>
    </BaseLayout>
  );
};

export default TrialNotificationEmail;

const contentSection = { padding: "32px" };
const heading = {
  color: "#111827",
  fontSize: "24px",
  fontWeight: "700" as const,
  lineHeight: "1.3",
  margin: "0 0 16px",
};
const paragraph = {
  color: "#4b5563",
  fontSize: "15px",
  lineHeight: "1.6",
  margin: "0 0 20px",
};
const buttonContainer = { textAlign: "center" as const, margin: "8px 0 24px" };
