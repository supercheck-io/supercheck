import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, EmailButton, ManageBillingLink } from "./base-layout";
// The JSON catalog, not trial-limits: that module loads the database client into every email render.
import catalog from "@/lib/billing/plan-catalog.json";

export type TrialNotificationKind = "welcome" | "day3Tip" | "ending" | "ended" | "browserHalf" | "browserFull";

const free = catalog.free.limits;
const FREE_INCLUDES = `up to ${free.maxMonitors} uptime monitors, checked every ${free.minCheckIntervalMinutes} minutes, and ${free.maxStatusPages} status page`;

/** Onboarding emails teach the product; they carry no billing footer. */
const isOnboarding = (kind: TrialNotificationKind) => kind === "welcome" || kind === "day3Tip";

interface TrialNotificationEmailProps {
  organizationName: string;
  kind: TrialNotificationKind;
  daysRemaining: number;
  /** Browser-minute allowance, named in the usage emails. */
  browserMinutes?: number;
  /** Ending and ended only: what moving to the Free plan will pause and archive, or did. */
  monitorCount?: number;
  statusPageCount?: number;
  /** No monitor, status page, test or job. */
  isEmpty?: boolean;
  subscribeUrl: string;
  /** Where the button goes when it is not the plan page (welcome and tip emails). */
  ctaUrl?: string;
  /** Billing page; adds a "Manage billing" footer link. */
  manageBillingUrl?: string;
  /** Tip only. */
  unsubscribeUrl?: string;
  /** Ending only: on-call is in use, so paging stops with the trial. */
  pagingStops?: boolean;
}

interface Account {
  monitorCount: number;
  statusPageCount: number;
  isEmpty: boolean;
}
const NO_ACCOUNT: Account = { monitorCount: 0, statusPageCount: 0, isEmpty: false };

/** "your monitor", "your 3 status pages"; empty when there is none. */
const yours = (count: number, noun: string) => (count === 0 ? "" : count === 1 ? `your ${noun}` : `your ${count} ${noun}s`);

/** "Your 3 monitors are paused and your status page is archived." from the parts that apply. */
function sentence(monitorPart: string, pagePart: string) {
  const text = [monitorPart, pagePart].filter(Boolean).join(" and ");
  return text && `${text[0].toUpperCase()}${text.slice(1)}.`;
}

const COPY: Record<
  TrialNotificationKind,
  (days: number, minutes: number, account: Account) => {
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
  ending: (days, _minutes, { monitorCount, statusPageCount, isEmpty }) => {
    const left = `${days} ${days === 1 ? "day" : "days"}`;
    const base = { title: `Your trial ends in ${left}`, heading: `Your free trial ends in ${left}` };
    if (isEmpty) {
      return {
        ...base,
        body: `You have no monitor set up yet. There is still time to try everything with your own website. After the trial you move to the Free plan, which runs ${FREE_INCLUDES}.`,
        cta: "Start monitoring",
      };
    }
    const monitorsText = yours(monitorCount, "monitor");
    const pagesText = yours(statusPageCount, "status page");
    const change = sentence(
      monitorsText && `${monitorsText} will be paused`,
      pagesText && `${pagesText} will be archived`,
    );
    if (!change) {
      return {
        ...base,
        body: `After the trial you move to the Free plan, which runs ${FREE_INCLUDES}. Test and job runs stop. Choose a plan to keep running them. Nothing is deleted.`,
        cta: "See plans",
      };
    }
    return {
      ...base,
      body: `Subscribe to keep your whole setup running. If the trial ends first, you move to the Free plan, which runs ${FREE_INCLUDES}, and ${change[0].toLowerCase()}${change.slice(1)} Nothing is deleted, and subscribing restores what the end of the trial paused or archived.`,
      cta: "Keep everything running",
    };
  },
  ended: (_days, _minutes, { monitorCount, statusPageCount, isEmpty }) => {
    const base = { title: "Your trial has ended", heading: "Your free trial has ended" };
    if (isEmpty) {
      return {
        ...base,
        body: `You are now on the Free plan, which runs ${FREE_INCLUDES}. You can create your first monitor any time. If you ran out of time, reply and tell us what you wanted to check.`,
        cta: "See plans",
      };
    }
    const monitorsText = yours(monitorCount, "monitor");
    const pagesText = yours(statusPageCount, "status page");
    const change = sentence(
      monitorsText && `${monitorsText} ${monitorCount === 1 ? "is" : "are"} paused`,
      pagesText && `${pagesText} ${statusPageCount === 1 ? "is" : "are"} archived`,
    );
    const kept = `Nothing was deleted: your tests, monitors and status pages are kept, and check details from the last ${catalog.trial.retention.dataRetentionDays} days.`;
    return change
      ? { ...base, body: `You are now on the Free plan, which runs ${FREE_INCLUDES}. ${change} ${kept} You can choose which monitors run. Choose a plan and what the end of the trial paused or archived is restored automatically. Monitors you paused yourself stay paused.`, cta: "Restore my setup" }
      : { ...base, body: `You are now on the Free plan, which runs ${FREE_INCLUDES}. Test and job runs have stopped. ${kept} Choose a plan to run them again.`, cta: "See plans" };
  },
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
  const { title } = COPY[kind](daysRemaining, browserMinutes, NO_ACCOUNT);
  return `[Supercheck] ${title}: ${organizationName}`;
}

export const TrialNotificationEmail = ({
  organizationName = "Acme Corp",
  kind = "welcome",
  daysRemaining = 30,
  browserMinutes = 1000,
  monitorCount = 1,
  statusPageCount = 0,
  isEmpty = false,
  subscribeUrl = "https://app.supercheck.io/subscribe",
  ctaUrl,
  manageBillingUrl,
  unsubscribeUrl,
  pagingStops = false,
}: TrialNotificationEmailProps) => {
  const copy = COPY[kind](daysRemaining, browserMinutes, { monitorCount, statusPageCount, isEmpty });
  return (
    <BaseLayout
      preview={copy.heading}
      title="Free trial"
      reason={isOnboarding(kind) ? "You received this because your organization started a free trial." : "You received this because you manage billing for this organization."}
      manage={unsubscribeUrl ? { href: unsubscribeUrl, label: "Unsubscribe from setup emails" } : undefined}
      footer={isOnboarding(kind) ? undefined : <ManageBillingLink href={manageBillingUrl} />}
    >
      <Section style={contentSection}>
        <Text style={heading}>{copy.heading}</Text>
        <Text style={paragraph}>
          <strong>{organizationName}</strong>
        </Text>
        <Text style={paragraph}>{copy.body}</Text>
        {pagingStops && <Text style={paragraph}>When the trial ends, on-call paging stops too unless you choose Plus or Pro: new incidents will page nobody.</Text>}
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
