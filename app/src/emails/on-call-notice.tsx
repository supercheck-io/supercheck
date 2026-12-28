import { Link, Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, DetailsTable, EmailButton, RunbookLinks, type DetailField } from "./base-layout";
import { runbookLabel, type RunbookLink } from "../lib/runbook-url";

export interface OnCallNoticeEmailProps {
  title: string;
  message: string;
  url: string;
  /** Pages that go out together. `more` were left out of the list. */
  incidents?: { url: string; text: string; runbooks?: RunbookLink[] }[];
  more?: number;
  /** What the button says. */
  action?: string;
  /** The schedule and the shift times; none on a test page. */
  fields?: DetailField[];
  /** Why they got it, when it is not because they can be paged. */
  reason?: string;
}

/** A shift that starts, a test page, or several incidents at once. A page about one incident uses the incident email. */
export const OnCallNoticeEmail = ({ title, message, url, fields, incidents, more, action, reason }: OnCallNoticeEmailProps) => (
  <BaseLayout preview={message} title={title} reason={reason ?? "You received this because Supercheck can page you when you are on call."}>
    <Section style={contentSection}>
      <Text style={paragraph}>{message}</Text>
      {incidents?.map(({ url, text, runbooks }) => (
        <React.Fragment key={url}>
          <Text style={paragraph}><Link href={url}>{text}</Link></Text>
          <RunbookLinks links={runbooks?.map((link) => ({ url: link.url, label: runbookLabel(link, runbooks.length) }))} />
        </React.Fragment>
      ))}
      {more ? <Text style={paragraph}>And {more} more.</Text> : null}
    </Section>
    {fields?.length ? <DetailsTable heading="Shift details" fields={fields} /> : null}
    <Section style={buttonSection}>
      <EmailButton href={url}>{action ?? (incidents ? "Open incidents" : "Open on-call")}</EmailButton>
    </Section>
  </BaseLayout>
);

const contentSection = { padding: "32px 32px 8px" };
const paragraph = { color: "#4b5563", fontSize: "15px", lineHeight: "1.6", margin: "0 0 16px" };
const buttonSection = { padding: "0 32px 32px", textAlign: "center" as const };

export default OnCallNoticeEmail;
