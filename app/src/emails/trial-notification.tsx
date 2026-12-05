import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, EmailButton, ManageBillingLink } from "./base-layout";
// The JSON catalog, not trial-limits: that module loads the database client into every email render.
import catalog from "@/lib/billing/plan-catalog.json";

export type TrialNotificationKind = "midway" | "ending" | "ended" | "browserHalf" | "browserFull";

interface TrialNotificationEmailProps {
  organizationName: string;
  kind: TrialNotificationKind;
  daysRemaining: number;
  /** Browser-minute allowance, named in the usage emails. */
  browserMinutes?: number;
  subscribeUrl: string;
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
  midway: (days) => ({
    title: "Your trial is halfway through",
    heading: `${days} days left in your free trial`,
    body: "Make the most of it: add your monitors, publish a status page, and try an AI SRE investigation. When you are ready to keep going, choose a plan and everything stays exactly as you set it up.",
    cta: "Choose a plan",
  }),
  ending: () => ({
    title: "Your trial ends tomorrow",
    heading: "Your free trial ends within a day",
    body: "Subscribe to keep your monitors running and your status pages online. If the trial ends first, your monitors are paused and your status pages are archived. Nothing is deleted, and subscribing restores them.",
    cta: "Keep everything running",
  }),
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
  kind = "midway",
  daysRemaining = 7,
  browserMinutes = 1000,
  subscribeUrl = "https://app.supercheck.io/subscribe",
  manageBillingUrl,
}: TrialNotificationEmailProps) => {
  const copy = COPY[kind](daysRemaining, browserMinutes);
  return (
    <BaseLayout
      preview={copy.heading}
      title="Free trial"
      reason="You received this because you manage billing for this organization."
      footer={<ManageBillingLink href={manageBillingUrl} />}
    >
      <Section style={contentSection}>
        <Text style={heading}>{copy.heading}</Text>
        <Text style={paragraph}>
          <strong>{organizationName}</strong>
        </Text>
        <Text style={paragraph}>{copy.body}</Text>
        <Section style={buttonContainer}>
          <EmailButton href={subscribeUrl}>{copy.cta}</EmailButton>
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
