import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, EmailButton } from "./base-layout";

export interface OnCallEndingEmailProps {
  organizationName: string;
  endsAt: Date;
  plansUrl: string;
}

const day = (date: Date) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(date);

export const onCallEndingSubject = (endsAt: Date) => `[Supercheck] On-call paging stops on ${day(endsAt)}`;

export const OnCallEndingEmail = ({ organizationName, endsAt, plansUrl }: OnCallEndingEmailProps) => (
  <BaseLayout preview={`On-call paging stops on ${day(endsAt)}`} title="On-call paging is ending" reason="You received this because you manage this organization's plan.">
    <Section style={contentSection}>
      <Text style={paragraph}>
        The plan of <strong>{organizationName}</strong> ends on {day(endsAt)} (UTC). From then on, new incidents page nobody on call.
      </Text>
      <Text style={paragraph}>Your schedules and escalation policies are kept. To keep paging, choose a plan before that date.</Text>
    </Section>
    <Section style={buttonSection}>
      <EmailButton href={plansUrl}>See plans</EmailButton>
    </Section>
  </BaseLayout>
);

const contentSection = { padding: "32px 32px 8px" };
const paragraph = { color: "#4b5563", fontSize: "15px", lineHeight: "1.6", margin: "0 0 16px" };
const buttonSection = { padding: "0 32px 32px", textAlign: "center" as const };

export default OnCallEndingEmail;
