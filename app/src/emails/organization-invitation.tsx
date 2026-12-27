import { Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, Callout, DetailsTable, EmailButton, FallbackLink, formatEmailTime } from "./base-layout";
import { shortList, userEmailText, userText } from "./user-text";

export interface OrganizationInvitationEmailProps {
  inviteUrl: string;
  organizationName: string;
  role: string;
  /** Projects the invitation is for; only project admins and editors have them. */
  projectNames?: string[];
  inviterName?: string | null;
  inviterEmail?: string | null;
  expiresAt: Date;
  /** The second email, shortly before the invitation expires. */
  reminder?: boolean;
}

const ROLE_LABELS: Record<string, string> = {
  super_admin: "Super admin",
  org_owner: "Organization owner",
  org_admin: "Organization admin",
  project_admin: "Project admin",
  project_editor: "Project editor",
  project_viewer: "Project viewer",
};

/** "PROJECT_EDITOR" / "project_editor" -> "Project editor". */
export const roleDisplayName = (role: string) => {
  const key = role.toLowerCase();
  const words = key.replace(/_/g, " ");
  return ROLE_LABELS[key] ?? words.charAt(0).toUpperCase() + words.slice(1);
};

/** What each role can do and where. On-call belongs in the `can` sentences: "..., and be put on call for them." */
const ROLE_ACCESS: Record<string, (projects: string) => { can: string; projects: string }> = {
  org_admin: () => ({
    can: "You can manage members, projects and settings, and create, edit and delete in every project.",
    projects: "All projects",
  }),
  project_admin: (projects) => ({
    can: `You can create, edit and delete in ${projects}, and manage project settings and members there.`,
    projects: `${projects}. Other projects stay hidden.`,
  }),
  project_editor: (projects) => ({
    can: `You can create and edit in ${projects}.`,
    projects: `${projects}. Other projects stay hidden.`,
  }),
  project_viewer: () => ({
    can: "You can see every project, but not change anything.",
    projects: "All projects, read only",
  }),
};

const organizationText = (name: string) => userText(name) || "an organization";

export const organizationInvitationSubject = ({
  organizationName,
  inviterName,
  reminder,
}: Pick<OrganizationInvitationEmailProps, "organizationName" | "inviterName" | "reminder">): string => {
  const inviter = userText(inviterName);
  const organization = organizationText(organizationName);
  const subject = inviter
    ? `${inviter} invited you to ${organization} on Supercheck`
    : `You're invited to ${organization} on Supercheck`;
  return reminder ? `Reminder: ${subject}` : subject;
};

export const OrganizationInvitationEmail = ({
  inviteUrl = "https://supercheck.io/invite/abc123",
  organizationName = "Acme Corp",
  role = "project_viewer",
  projectNames = [],
  inviterName,
  inviterEmail,
  expiresAt = new Date("2030-01-01T09:00:00Z"),
  reminder = false,
}: OrganizationInvitationEmailProps) => {
  const organization = organizationText(organizationName);
  const inviter = userText(inviterName);
  const address = userEmailText(inviterEmail);
  const label = roleDisplayName(role);
  const access = ROLE_ACCESS[role.toLowerCase()]?.(
    shortList(projectNames.map((name) => userText(name, 40) || "a project")) || "the projects you are assigned to",
  );
  const expiry = formatEmailTime(expiresAt);
  return (
    <BaseLayout
      preview={reminder ? `Your invitation to ${organization} expires on ${expiry}.` : `Join ${organization} as ${label}. The invitation expires on ${expiry}.`}
      title={`Join ${organization} on Supercheck`}
      reason={`You received this because someone in ${organization} invited this address to Supercheck.`}
    >
      <Section style={contentSection}>
        <Text style={paragraph}>
          {inviter || address ? (
            <>
              <strong style={strong}>{inviter || address}</strong>
              {inviter && address ? ` (${address})` : ""} invited you to join <strong style={strong}>{organization}</strong> on Supercheck.
            </>
          ) : (
            <>
              You&apos;re invited to join <strong style={strong}>{organization}</strong> on Supercheck.
            </>
          )}
          {reminder ? " You have not answered yet, and the invitation expires soon." : ""}
        </Text>
        <Text style={paragraph}>
          Supercheck tests and monitors websites and APIs, and alerts the team when something breaks.
        </Text>
      </Section>

      <DetailsTable
        heading="Invitation"
        fields={[
          { title: "Organization", value: organization },
          { title: "Role", value: access ? `${label}. ${access.can}` : label },
          ...(access ? [{ title: "Project access", value: access.projects }] : []),
        ]}
      />

      <Section style={actionSection}>
        <Section style={buttonContainer}>
          <EmailButton href={inviteUrl}>Accept invitation</EmailButton>
        </Section>

        <FallbackLink href={inviteUrl} />

        <Callout
          tone="warning"
          title={`This invitation expires on ${expiry}`}
          lines={["If you did not expect this invitation, you can ignore this email."]}
        />
      </Section>
    </BaseLayout>
  );
};

const contentSection = {
  padding: "32px 32px 0",
};

const actionSection = {
  padding: "0 32px 32px",
};

const paragraph = {
  color: "#4b5563",
  fontSize: "15px",
  lineHeight: "1.6",
  margin: "0 0 24px",
};

const strong = {
  color: "#111827",
};

const buttonContainer = {
  textAlign: "center" as const,
  margin: "0 0 24px",
};

export default OrganizationInvitationEmail;
