import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, EmailButton } from "./base-layout";

export interface OnCallNoticeEmailProps {
  title: string;
  message: string;
  url: string;
}

/** A shift that starts, or a test page. Pages about an incident use the incident email. */
export const OnCallNoticeEmail = ({ title, message, url }: OnCallNoticeEmailProps) => (
  <BaseLayout preview={message} title={title} reason="You received this because you are part of an on-call schedule in Supercheck.">
    <Section style={{ padding: "32px 32px 8px" }}>
      <Text style={{ color: "#4b5563", fontSize: "15px", lineHeight: "1.6", margin: "0 0 16px" }}>{message}</Text>
    </Section>
    <EmailButton href={url}>Open on-call</EmailButton>
  </BaseLayout>
);

export default OnCallNoticeEmail;
