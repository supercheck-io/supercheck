import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, EmailButton } from "./base-layout";

export type OwnershipTransferRecipient = "new_owner" | "previous_owner";

interface OwnershipTransferEmailProps {
  recipient: OwnershipTransferRecipient;
  organizationName: string;
  /** The other side of the transfer: who handed it over, or who received it. */
  otherPersonName: string;
  organizationUrl: string;
}

const copy = (recipient: OwnershipTransferRecipient, organizationName: string, otherPersonName: string) =>
  recipient === "new_owner"
    ? {
        subject: `[Supercheck] You now own ${organizationName}`,
        title: "You are now the owner",
        body: `${otherPersonName} transferred this organization to you. You can manage billing, transfer ownership and delete the organization. ${otherPersonName} is now an Org Admin.`,
      }
    : {
        subject: `[Supercheck] Ownership of ${organizationName} transferred`,
        title: "Ownership was transferred",
        body: `You transferred this organization to ${otherPersonName} and are now an Org Admin. Only ${otherPersonName} can transfer it back. If this wasn't you, reset your password and contact support.`,
      };

export const ownershipTransferSubject = (props: Pick<OwnershipTransferEmailProps, "recipient" | "organizationName">): string =>
  copy(props.recipient, props.organizationName, "").subject;

export const OwnershipTransferEmail = ({
  recipient = "new_owner",
  organizationName = "Acme Corp",
  otherPersonName = "Ada Lovelace",
  organizationUrl = "https://app.supercheck.io/org-admin",
}: OwnershipTransferEmailProps) => {
  const text = copy(recipient, organizationName, otherPersonName);
  return (
    <BaseLayout preview={`${text.title}: ${organizationName}`} title={text.title} reason={`You received this because the owner of ${organizationName} changed.`}>
      <Section style={contentSection}>
        <Text style={paragraph}><strong>{organizationName}</strong></Text>
        <Text style={paragraph}>{text.body}</Text>
        <Section style={buttonContainer}>
          <EmailButton href={organizationUrl}>Open organization</EmailButton>
        </Section>
      </Section>
    </BaseLayout>
  );
};

export default OwnershipTransferEmail;

const contentSection = { padding: "32px" };
const paragraph = { color: "#4b5563", fontSize: "15px", lineHeight: "1.6", margin: "0 0 20px" };
const buttonContainer = { textAlign: "center" as const, margin: "8px 0 24px" };
