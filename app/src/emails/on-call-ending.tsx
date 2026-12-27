import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, DetailsTable, EmailButton, type DetailField } from "./base-layout";

export interface OnCallEndingEmailProps {
  organizationName: string;
  /** When the plan ends; null once on-call has stopped. */
  endsAt: Date | null;
  /** Once it has stopped: each schedule with the people on it. */
  schedules?: DetailField[];
  plansUrl: string;
}

const day = (date: Date) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(date);

export const onCallEndingSubject = (endsAt: Date | null) => `[Supercheck] ${headline(endsAt)}`;
const headline = (endsAt: Date | null) => (endsAt ? `On-call paging stops on ${day(endsAt)}` : "On-call paging has stopped");

/** Before a cancelled plan ends, and once after a plan or trial has ended. */
export const OnCallEndingEmail = ({ organizationName, endsAt, schedules, plansUrl }: OnCallEndingEmailProps) => (
  <BaseLayout preview={headline(endsAt)} title={endsAt ? "On-call paging is ending" : "On-call paging has stopped"} reason="You received this because you manage this organization.">
    <Section style={contentSection}>
      {endsAt ? (
        <Text style={paragraph}>
          The plan of <strong>{organizationName}</strong> ends on {day(endsAt)} (UTC). From then on, new incidents page nobody on call.
        </Text>
      ) : (
        <Text style={paragraph}>
          The plan or trial of <strong>{organizationName}</strong> has ended. New incidents page nobody, and the people below no longer get on-call messages.
        </Text>
      )}
      <Text style={paragraph}>Your schedules and escalation policies are kept. {endsAt ? "To keep paging, choose Plus or Pro before that date." : "Paging starts again when you choose Plus or Pro."}</Text>
    </Section>
    {schedules?.length ? <DetailsTable heading="On-call schedules" fields={schedules} /> : null}
    <Section style={buttonSection}>
      <EmailButton href={plansUrl}>See plans</EmailButton>
    </Section>
  </BaseLayout>
);

const contentSection = { padding: "32px 32px 8px" };
const paragraph = { color: "#4b5563", fontSize: "15px", lineHeight: "1.6", margin: "0 0 16px" };
const buttonSection = { padding: "0 32px 32px", textAlign: "center" as const };

export default OnCallEndingEmail;
