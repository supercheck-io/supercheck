/**
 * Email Template Renderer Service
 *
 * This service provides a unified interface for rendering email templates
 * using react-email. It can be used directly in the app (server-side) or
 * via the API endpoint for external services like the worker.
 */

import { render } from "@react-email/render";
import {
  PasswordResetEmail,
  EmailVerificationEmail,
  ExistingAccountEmail,
  TwoFactorChangeEmail,
  twoFactorChangeSubject,
  type TwoFactorChange,
  OrganizationInvitationEmail,
  organizationInvitationSubject,
  type OrganizationInvitationEmailProps,
  MembersJoinedEmail,
  membersJoinedSubject,
  type MembersJoinedEmailProps,
  StatusPageVerificationEmail,
  StatusPageWelcomeEmail,
  IncidentNotificationEmail,
  IncidentUpdateEmail,
  incidentUpdateSubject,
  type IncidentUpdateEmailProps,
  OnCallEndingEmail,
  onCallEndingSubject,
  type OnCallEndingEmailProps,
  OnCallNoticeEmail,
  type OnCallNoticeEmailProps,
  TestEmail,
  UsageNotificationEmail,
  usageNotificationTitle,
  TrialNotificationEmail,
  SetupNudgeEmail,
  setupNudgeSubject,
  trialNotificationSubject,
  OrganizationDeletionEmail,
  organizationDeletionSubject,
  OwnershipTransferEmail,
  ownershipTransferSubject,
  type OwnershipTransferRecipient,
  type OrganizationDeletionKind,
  PLAIN_TEXT_RENDER_OPTIONS,
  type TrialNotificationKind,
} from "@/emails";
import {
  getTranslations,
  getLocaleForLanguage,
  translateIncidentStatus,
} from "@/lib/status-page-translations";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Password Reset Email
 */
export async function renderPasswordResetEmail(params: {
  resetUrl: string;
  userEmail: string;
  userName?: string;
}): Promise<RenderedEmail> {
  const component = PasswordResetEmail(params);

  return {
    subject: "[Supercheck] Reset your password",
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Sent instead of a verification email when a sign-up targets an address that already has an account.
 */
export async function renderExistingAccountEmail(params: {
  signInUrl: string;
  resetUrl: string;
  userEmail: string;
}): Promise<RenderedEmail> {
  const component = ExistingAccountEmail(params);

  return {
    subject: "[Supercheck] You already have an account",
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

export type { TwoFactorChange };

/**
 * Sent whenever the account's second factor changes (OWASP: notify out of band).
 */
export async function renderTwoFactorChangeEmail(params: {
  change: TwoFactorChange;
  userEmail: string;
  resetUrl: string;
}): Promise<RenderedEmail> {
  const component = TwoFactorChangeEmail(params);
  return {
    subject: twoFactorChangeSubject(params.change),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Email Verification Email
 */
export async function renderEmailVerificationEmail(params: {
  verificationUrl: string;
  userEmail: string;
  userName?: string;
}): Promise<RenderedEmail> {
  const component = EmailVerificationEmail(params);

  return {
    subject: "[Supercheck] Verify your email address",
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Organization Invitation Email, and its reminder
 */
export async function renderOrganizationInvitationEmail(params: OrganizationInvitationEmailProps): Promise<RenderedEmail> {
  const component = OrganizationInvitationEmail(params);

  return {
    subject: organizationInvitationSubject(params),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/** Tells the inviter who accepted. */
export async function renderMembersJoinedEmail(params: MembersJoinedEmailProps): Promise<RenderedEmail> {
  const component = MembersJoinedEmail(params);

  return {
    subject: membersJoinedSubject(params),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Status Page Verification Email
 */
export async function renderStatusPageVerificationEmail(params: {
  logoUrl?: string;
  verificationUrl: string;
  statusPageName: string;
  language?: string;
}): Promise<RenderedEmail> {
  const component = StatusPageVerificationEmail(params);
  const t = getTranslations(params.language ?? "en");

  return {
    subject: `${t.emailSubjectVerify} ${params.statusPageName}`,
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Status Page Welcome Email
 */
export async function renderStatusPageWelcomeEmail(params: {
  logoUrl?: string;
  statusPageName: string;
  statusPageUrl: string;
  unsubscribeUrl: string;
  language?: string;
}): Promise<RenderedEmail> {
  const component = StatusPageWelcomeEmail(params);
  const t = getTranslations(params.language ?? "en");

  return {
    subject: `${t.emailSubjectWelcome} ${params.statusPageName}`,
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Incident Notification Email
 */
export async function renderIncidentNotificationEmail(params: {
  logoUrl?: string;
  statusPageName: string;
  statusPageUrl: string;
  incidentName: string;
  incidentStatus: string;
  incidentImpact: string;
  incidentDescription: string;
  affectedComponents: string[];
  updateTimestamp: string;
  /** Maintenance (scheduled, in progress or completed) rather than an incident. */
  maintenance?: boolean;
  unsubscribeUrl?: string;
  supportUrl?: string | null;
  language?: string;
}): Promise<RenderedEmail> {
  const component = IncidentNotificationEmail(params);
  const language = params.language ?? "en";
  const t = getTranslations(language);
  const locale = getLocaleForLanguage(language);
  const translatedStatus = translateIncidentStatus(params.incidentStatus, t);

  return {
    subject: `[${translatedStatus.toLocaleUpperCase(locale)}] ${params.incidentName} - ${params.statusPageName}`,
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Test Email
 */
export async function renderTestEmail(params?: {
  testMessage?: string;
}): Promise<RenderedEmail> {
  const component = TestEmail(params || {});

  return {
    subject: "[Supercheck] Test email",
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Usage Notification Email
 */
export async function renderUsageNotificationEmail(params: {
  organizationName: string;
  notificationType:
    | "usage_50_percent"
    | "usage_80_percent"
    | "usage_90_percent"
    | "usage_100_percent"
    | "spending_limit_warning"
    | "spending_limit_reached";
  resourceType: "playwright" | "k6" | "ai" | "sre" | "combined" | "spending";
  usageAmount: number;
  usageLimit: number;
  usagePercentage: number;
  currentSpendingDollars?: number;
  spendingLimitDollars?: number;
  hardStop?: boolean;
  billingPageUrl: string;
  periodEndDate?: string;
}): Promise<RenderedEmail> {
  const component = UsageNotificationEmail(params);

  return {
    subject: `[Supercheck] ${usageNotificationTitle(params.notificationType)}: ${params.organizationName}`,
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Free trial email (welcome, day-3 tip, ending, ended, browser usage)
 */
export async function renderTrialNotificationEmail(params: {
  organizationName: string;
  kind: TrialNotificationKind;
  daysRemaining: number;
  browserMinutes?: number;
  monitorCount?: number;
  statusPageCount?: number;
  isEmpty?: boolean;
  subscribeUrl: string;
  ctaUrl?: string;
  manageBillingUrl?: string;
  unsubscribeUrl?: string;
  pagingStops?: boolean;
}): Promise<RenderedEmail> {
  const component = TrialNotificationEmail(params);

  return {
    subject: trialNotificationSubject(params.kind, params.organizationName, params.daysRemaining, params.browserMinutes),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Reminder for a trial with nothing set up
 */
export async function renderSetupNudgeEmail(params: {
  organizationName: string;
  setupUrl: string;
  unsubscribeUrl: string;
}): Promise<RenderedEmail> {
  const component = SetupNudgeEmail(params);

  return {
    subject: setupNudgeSubject(params.organizationName),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Team-facing incident update email (created, assigned, resolved, ...).
 * Not the public status-page subscriber email (see renderIncidentNotificationEmail).
 */
export async function renderIncidentUpdateEmail(
  params: IncidentUpdateEmailProps,
): Promise<RenderedEmail> {
  const component = IncidentUpdateEmail(params);

  return {
    subject: incidentUpdateSubject(params),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/**
 * Organization deletion notices: requested, 7 and 1 day reminders, completed.
 */
export async function renderOrganizationDeletionEmail(params: {
  organizationName: string;
  kind: OrganizationDeletionKind;
  purgeDate?: Date;
  daysRemaining?: number;
  settingsUrl?: string;
  projectName?: string;
}): Promise<RenderedEmail> {
  const component = OrganizationDeletionEmail(params);
  return {
    subject: organizationDeletionSubject(params.kind, params.organizationName, params.daysRemaining, params.projectName),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

/** Sent to both people after an organization changes owner. */
export async function renderOwnershipTransferEmail(params: {
  recipient: OwnershipTransferRecipient;
  organizationName: string;
  otherPersonName: string;
  organizationUrl: string;
}): Promise<RenderedEmail> {
  const component = OwnershipTransferEmail(params);
  return {
    subject: ownershipTransferSubject(params),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

export async function renderOnCallNoticeEmail(params: OnCallNoticeEmailProps): Promise<RenderedEmail> {
  const component = OnCallNoticeEmail(params);
  return {
    subject: `[Supercheck] ${params.title}`,
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}

export async function renderOnCallEndingEmail(params: OnCallEndingEmailProps): Promise<RenderedEmail> {
  const component = OnCallEndingEmail(params);
  return {
    subject: onCallEndingSubject(params.endsAt),
    html: await render(component, { pretty: false }),
    text: await render(component, PLAIN_TEXT_RENDER_OPTIONS),
  };
}
