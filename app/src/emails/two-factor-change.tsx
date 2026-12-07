import { Link, Section, Text } from "@react-email/components";
import * as React from "react";
import { BaseLayout, Callout } from "./base-layout";

export type TwoFactorChange = "enabled" | "disabled" | "backup_codes" | "reset_by_admin" | "locked";

const COPY: Record<TwoFactorChange, { subject: string; title: string; body: string }> = {
  enabled: {
    subject: "[Supercheck] Two-factor authentication turned on",
    title: "Two-factor authentication is on",
    body: "Signing in to your account now also needs a code from your authenticator app or one of your backup codes.",
  },
  disabled: {
    subject: "[Supercheck] Two-factor authentication turned off",
    title: "Two-factor authentication is off",
    body: "Signing in to your account no longer needs a code from your authenticator app. Your other sessions were signed out.",
  },
  backup_codes: {
    subject: "[Supercheck] New backup codes created",
    title: "New backup codes were created",
    body: "New two-factor backup codes were created for your account. The previous codes no longer work.",
  },
  locked: {
    subject: "[Supercheck] Too many wrong two-factor codes",
    title: "Two-factor code entry is paused",
    body: "Wrong two-factor codes were entered for your account 10 times, so code entry is paused for 15 minutes. Whoever entered them had already signed in with your password or your GitHub or Google account.",
  },
  reset_by_admin: {
    subject: "[Supercheck] Two-factor authentication was reset",
    title: "Two-factor authentication was reset",
    body: "Supercheck support reset two-factor authentication on your account at your request. You were signed out everywhere, and your CLI tokens and connected apps were revoked. Set up two-factor authentication again from your account settings.",
  },
};

export const twoFactorChangeSubject = (change: TwoFactorChange) => COPY[change].subject;

export const TwoFactorChangeEmail = ({
  change = "enabled",
  userEmail = "user@example.com",
  resetUrl = "https://supercheck.io/forgot-password",
}: {
  change: TwoFactorChange;
  userEmail: string;
  resetUrl: string;
}) => (
  <BaseLayout
    preview={COPY[change].title}
    title={COPY[change].title}
    reason={
      change === "locked"
        ? `You received this because wrong two-factor codes were entered for ${userEmail}.`
        : `You received this because the security settings of ${userEmail} changed.`
    }
  >
    <Section style={contentSection}>
      <Text style={paragraph}>{COPY[change].body}</Text>
      <Callout
        tone="neutral"
        lines={["If this wasn't you, reset your password now and contact support."]}
      />
      <Text style={paragraph}>
        <Link href={resetUrl} style={link}>
          Reset your password
        </Link>
      </Text>
    </Section>
  </BaseLayout>
);

const contentSection = { padding: "32px" };
const paragraph = { color: "#4b5563", fontSize: "15px", lineHeight: "1.6", margin: "0 0 16px" };
const link = { color: "#1d4ed8", textDecoration: "underline" };

export default TwoFactorChangeEmail;
