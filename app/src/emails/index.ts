/**
 * Centralized Email Templates
 *
 * All email templates are defined here using react-email components.
 * This provides a single source of truth for all email communications
 * across the application and worker services.
 */

export { BaseLayout, PLAIN_TEXT_RENDER_OPTIONS } from "./base-layout";
export { PasswordResetEmail } from "./password-reset";
export { ExistingAccountEmail } from "./existing-account";
export { TwoFactorChangeEmail, twoFactorChangeSubject, type TwoFactorChange } from "./two-factor-change";
export { EmailVerificationEmail } from "./email-verification";
export { OrganizationInvitationEmail, organizationInvitationSubject, type OrganizationInvitationEmailProps } from "./organization-invitation";
export { MembersJoinedEmail, membersJoinedSubject, type MembersJoinedEmailProps } from "./members-joined";
export { StatusPageVerificationEmail } from "./status-page-verification";
export { StatusPageWelcomeEmail } from "./status-page-welcome";
export { IncidentNotificationEmail } from "./incident-notification";
export { MonitorAlertEmail, alertEmailSubject } from "./monitor-alert";
export {
  IncidentUpdateEmail,
  incidentUpdateHeadline,
  incidentUpdateSubject,
  truncateSubjectTitle,
  type IncidentUpdateEmailProps,
  type IncidentUpdateEvent,
  type IncidentUpdateSeverity,
} from "./incident-update";
export { OnCallEndingEmail, onCallEndingSubject, type OnCallEndingEmailProps } from "./on-call-ending";
export { OnCallNoticeEmail, type OnCallNoticeEmailProps } from "./on-call-notice";
export { TestEmail } from "./test-email";
export { UsageNotificationEmail, usageNotificationTitle } from "./usage-notification";
export { TrialNotificationEmail, trialNotificationSubject, type TrialNotificationKind } from "./trial-notification";
export { SetupNudgeEmail, setupNudgeSubject } from "./setup-nudge";
export { OrganizationDeletionEmail, organizationDeletionSubject, type OrganizationDeletionKind } from "./organization-deletion";
export { OwnershipTransferEmail, ownershipTransferSubject, type OwnershipTransferRecipient } from "./ownership-transfer";
