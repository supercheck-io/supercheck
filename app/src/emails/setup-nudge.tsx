import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, EmailButton } from "./base-layout";

interface SetupNudgeEmailProps {
  organizationName: string;
  setupUrl: string;
  unsubscribeUrl: string;
}

const HEADING = "No monitor is running yet";

export const setupNudgeSubject = (organizationName: string) => `[Supercheck] ${HEADING}: ${organizationName}`;

export const SetupNudgeEmail = ({
  organizationName = "Acme Corp",
  setupUrl = "https://app.supercheck.io/setup",
  unsubscribeUrl = "https://app.supercheck.io/email/unsubscribe/token",
}: SetupNudgeEmailProps) => (
  <BaseLayout
    preview={HEADING}
    title="Free trial"
    reason="You received this because your organization started a free trial."
    manage={{ href: unsubscribeUrl, label: "Unsubscribe from setup emails" }}
  >
    <Section style={contentSection}>
      <Text style={heading}>{HEADING}</Text>
      <Text style={paragraph}>
        <strong>{organizationName}</strong>
      </Text>
      <Text style={paragraph}>
        Your Supercheck account is ready, but nothing is being checked yet. Enter your website address and add your email for alerts, and Supercheck checks it and emails you if it goes down.
      </Text>
      <Section style={buttonContainer}>
        <EmailButton href={setupUrl}>Start monitoring</EmailButton>
      </Section>
    </Section>
  </BaseLayout>
);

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
