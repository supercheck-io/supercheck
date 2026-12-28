import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, DetailsTable, EmailButton } from "./base-layout";
import { roleDisplayName } from "./organization-invitation";
import { userEmailText, userText } from "./user-text";

export interface MembersJoinedEmailProps {
  organizationName: string;
  /** Everyone who joined since the last email, first to join first. */
  members: Array<{ name: string | null; email: string; role: string }>;
  membersUrl: string;
}

const MAX_LISTED = 10;

const headline = ({ members }: Pick<MembersJoinedEmailProps, "members">) =>
  members.length === 1
    ? `${userText(members[0].name) || userEmailText(members[0].email) || "A new member"} joined`
    : `${members.length} people joined`;

const organizationText = (name: string) => userText(name) || "your organization";

export const membersJoinedSubject = (props: Pick<MembersJoinedEmailProps, "organizationName" | "members">): string =>
  `[Supercheck] ${headline(props)} ${organizationText(props.organizationName)}`;

export const MembersJoinedEmail = ({
  organizationName = "Acme Corp",
  members = [{ name: "Ada Lovelace", email: "ada@acme.io", role: "project_editor" }],
  membersUrl = "https://app.supercheck.io/org-admin?tab=members",
}: MembersJoinedEmailProps) => {
  const organization = organizationText(organizationName);
  const title = `${headline({ members })} ${organization}`;
  const more = members.length - MAX_LISTED;
  return (
    <BaseLayout
      preview={`${title}. They accepted your invitation.`}
      title={title}
      reason={`You received this because you sent ${members.length === 1 ? "this invitation" : "these invitations"}.`}
    >
      <Section style={contentSection}>
        <Text style={paragraph}>
          {members.length === 1 ? "Your invitation was accepted. The new member can use Supercheck now." : "Your invitations were accepted. The new members can use Supercheck now."}
        </Text>
      </Section>
      <DetailsTable
        heading={members.length === 1 ? "New member" : "New members"}
        fields={[
          ...members.slice(0, MAX_LISTED).map((member) => ({
            title: userText(member.name) || "New member",
            value: [userEmailText(member.email), roleDisplayName(member.role)].filter(Boolean).join(", "),
          })),
          ...(more > 0 ? [{ title: "Others", value: `${more} more` }] : []),
        ]}
      />
      <Section style={buttonContainer}>
        <EmailButton href={membersUrl}>View members</EmailButton>
      </Section>
    </BaseLayout>
  );
};

export default MembersJoinedEmail;

const contentSection = { padding: "32px 32px 0" };
const paragraph = { color: "#4b5563", fontSize: "15px", lineHeight: "1.6", margin: "0 0 24px" };
const buttonContainer = { textAlign: "center" as const, padding: "0 32px 32px" };
