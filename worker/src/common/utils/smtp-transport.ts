import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type SMTPPool from 'nodemailer/lib/smtp-pool';
import { isUndeliverableRecipient } from './email-recipient-policy';
import { scrubString } from '../sentry-scrub';

/**
 * One pooled SMTP transporter shared by every worker email sender. It is rebuilt
 * only when the SMTP env changes, and there is no verify() round trip per send.
 */

export interface SmtpDeliveryResult {
  sentCount: number;
  failedRecipients: string[];
  errors: Record<string, string>;
}

type Sender = {
  from: string | { name: string; address: string };
  replyTo?: string;
};

type SmtpSetup =
  { error: string } | { config: SMTPPool.Options; sender: Sender };

/** Stop starting new messages after this; with one message's timeouts a send stays inside the 120 s alert lease. */
const SEND_DEADLINE_MS = 60_000;

/** Failures that mean the server is unreachable: retrying the next recipient would only wait again. */
const CONNECTION_ERROR_CODES = new Set([
  'ECONNECTION',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ESOCKET',
  'EDNS',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EGREETING',
  'EAUTH',
]);

export function buildSmtpSetup(
  env: NodeJS.ProcessEnv = process.env,
): SmtpSetup {
  const host = env.SMTP_HOST;
  const user = env.SMTP_USER;
  const pass = env.SMTP_PASSWORD;
  const fromEmail = env.SMTP_FROM_EMAIL;
  if (!host) {
    return {
      error: 'SMTP environment variable not configured (missing SMTP_HOST)',
    };
  }
  if (Boolean(user) !== Boolean(pass)) {
    return {
      error:
        'SMTP authentication is partially configured (set both SMTP_USER and SMTP_PASSWORD, or leave both unset)',
    };
  }
  if (!fromEmail) {
    return { error: 'SMTP sender not configured (missing SMTP_FROM_EMAIL)' };
  }
  // Same default as the app's smtpSender, so every email shows one sender name.
  const fromName = env.SMTP_FROM_NAME?.trim() || 'Supercheck';
  const replyTo = env.SMTP_REPLY_TO?.trim();
  return {
    config: {
      pool: true,
      maxConnections: 3,
      maxMessages: 100,
      host,
      port: parseInt(env.SMTP_PORT || '587'),
      secure: env.SMTP_SECURE === 'true',
      ...(user && pass ? { auth: { user, pass } } : {}),
      tls: {
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2' as const, // Required for ZeptoMail and security best practices
      },
      // Bounded: an unreachable host fails one attempt in at most ~10s.
      connectionTimeout: 10000,
      greetingTimeout: 5000,
      socketTimeout: 30000,
    },
    sender: {
      // A display name is added only when SMTP_FROM_EMAIL is a bare address.
      from:
        fromName && !fromEmail.includes('<')
          ? { name: fromName, address: fromEmail }
          : fromEmail,
      ...(replyTo ? { replyTo } : {}),
    },
  };
}

let transporter: Transporter | undefined;
let transporterKey: string | undefined;

function getTransporter(config: SMTPPool.Options): Transporter {
  const key = JSON.stringify(config);
  if (!transporter || transporterKey !== key) {
    closeSmtpTransport();
    transporter = nodemailer.createTransport(config);
    transporterKey = key;
  }
  return transporter;
}

export function closeSmtpTransport(): void {
  try {
    transporter?.close?.();
  } catch {
    // closing a dead pool must never block shutdown
  }
  transporter = undefined;
  transporterKey = undefined;
}

/**
 * Sends one message to each recipient in turn. After the first connection-level
 * failure the remaining recipients fail immediately with the same error, so an
 * unreachable server costs one timeout per notification, not one per recipient.
 * Addresses on reserved or blocked domains are dropped first: they can only bounce, and
 * bounces get the SMTP account blocked. They count as neither sent nor failed.
 */
export async function sendMailToRecipients(
  allRecipients: string[],
  message: { subject: string; html: string; text: string },
  onWarn?: (msg: string) => void,
): Promise<SmtpDeliveryResult> {
  const recipients = allRecipients.filter((r) => !isUndeliverableRecipient(r));
  if (recipients.length < allRecipients.length) {
    onWarn?.(
      `Skipped ${allRecipients.length - recipients.length} recipient(s) on domains that do not accept email`,
    );
  }
  if (recipients.length === 0)
    return { sentCount: 0, failedRecipients: [], errors: {} };
  const setup = buildSmtpSetup();
  if ('error' in setup) {
    return {
      sentCount: 0,
      failedRecipients: [...recipients],
      errors: Object.fromEntries(recipients.map((r) => [r, setup.error])),
    };
  }
  const mailer = getTransporter(setup.config);
  let sentCount = 0;
  const failedRecipients: string[] = [];
  const errors: Record<string, string> = {};
  let connectionError: string | undefined;
  // One send stays well inside the 120 s alert claim lease (60 s plus one message's 30 s socket timeout), so a slow
  // server cannot let the next check take the claim over and send the same alert again.
  const deadline = Date.now() + SEND_DEADLINE_MS;

  for (const to of recipients) {
    if (!connectionError && Date.now() > deadline)
      connectionError = 'Email delivery deadline reached';
    if (connectionError) {
      failedRecipients.push(to);
      errors[to] = connectionError;
      continue;
    }
    try {
      await mailer.sendMail({ ...setup.sender, to, ...message });
      sentCount++;
    } catch (error) {
      // Scrubbed, as it is logged and shown to the customer: it can name the mail server or quote the rejected address.
      const msg = scrubString(
        error instanceof Error ? error.message : String(error),
      );
      onWarn?.(`SMTP delivery failed for a recipient: ${msg}`);
      failedRecipients.push(to);
      errors[to] = msg;
      const code = (error as { code?: unknown })?.code;
      if (typeof code === 'string' && CONNECTION_ERROR_CODES.has(code)) {
        connectionError = msg;
      }
    }
  }
  return { sentCount, failedRecipients, errors };
}
