import { Link, Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, DetailsTable, EmailButton, type DetailField } from "./base-layout";

export interface OnCallNoticeEmailProps {
  title: string;
  message: string;
  url: string;
  /** The schedule and the shift times; none on a test page. */
  incidents?: { url: string; text: string }[];
  fields?: DetailField[];
}

/** A shift that starts, or a test page. Pages about an incident use the incident email. */
export const OnCallNoticeEmail = ({ title, message, url, fields, incidents }: OnCallNoticeEmailProps) => (
  <BaseLayout preview={message} title={title} reason="You received this because Supercheck can page you when you are on call.">
    <Section style={contentSection}>
      <Text style={paragraph}>{message}</Text>
      {incidents?.map(({ url, text }) => <Text key={url} style={paragraph}><Link href={url}>{text}</Link></Text>)}
    </Section>
    {fields?.length ? <DetailsTable heading="Shift details" fields={fields} /> : null}
    <Section style={buttonSection}>
      <EmailButton href={url}>Open on-call</EmailButton>
    </Section>
  </BaseLayout>
);

const contentSection = { padding: "32px 32px 8px" };
const paragraph = { color: "#4b5563", fontSize: "15px", lineHeight: "1.6", margin: "0 0 16px" };
const buttonSection = { padding: "0 32px 32px", textAlign: "center" as const };

export default OnCallNoticeEmail;
