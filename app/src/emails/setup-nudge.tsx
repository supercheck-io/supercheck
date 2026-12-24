import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, EmailButton } from "./base-layout";

export type SetupNudgeKind = "setupNudge" | "setupQuestion";

interface SetupNudgeEmailProps {
  organizationName: string;
  kind: SetupNudgeKind;
  setupUrl: string;
  unsubscribeUrl: string;
}

const COPY: Record<SetupNudgeKind, { subject: (organizationName: string) => string; heading: string; paragraphs: string[]; cta?: string }> = {
  setupNudge: {
    subject: (organizationName) => `[Supercheck] No monitor is running yet: ${organizationName}`,
    heading: "No monitor is running yet",
    paragraphs: ["Your Supercheck account is ready, but nothing is being checked yet. Enter your website address and add your email for alerts, and Supercheck checks it and emails you if it goes down."],
    cta: "Start monitoring",
  },
  // A personal note that asks for a reply, so it has no button.
  setupQuestion: {
    subject: () => "[Supercheck] What were you hoping to monitor?",
    heading: "What were you hoping to monitor?",
    paragraphs: [
      "Hi, I'm Krishna and I build Supercheck. You signed up last week but nothing is set up yet. What were you hoping to monitor? Reply to this email and I'll help you get it running.",
      "Krishna",
    ],
  },
};

export const setupNudgeSubject = (kind: SetupNudgeKind, organizationName: string) => COPY[kind].subject(organizationName);

export const SetupNudgeEmail = ({
  organizationName = "Acme Corp",
  kind = "setupNudge",
  setupUrl = "https://app.supercheck.io/setup",
  unsubscribeUrl = "https://app.supercheck.io/email/unsubscribe/token",
}: SetupNudgeEmailProps) => {
  const copy = COPY[kind];
  return (
    <BaseLayout
      preview={copy.heading}
      title="Free trial"
      reason="You received this because your organization started a free trial."
      manage={{ href: unsubscribeUrl, label: "Unsubscribe from setup emails" }}
    >
      <Section style={contentSection}>
        <Text style={heading}>{copy.heading}</Text>
        {copy.cta && (
          <Text style={paragraph}>
            <strong>{organizationName}</strong>
          </Text>
        )}
        {copy.paragraphs.map((text) => (
          <Text key={text} style={paragraph}>{text}</Text>
        ))}
        {copy.cta && (
          <Section style={buttonContainer}>
            <EmailButton href={setupUrl}>{copy.cta}</EmailButton>
          </Section>
        )}
      </Section>
    </BaseLayout>
  );
};

export default SetupNudgeEmail;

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
