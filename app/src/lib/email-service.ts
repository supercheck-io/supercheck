import nodemailer, { type Transporter } from "nodemailer";
import type SMTPPool from "nodemailer/lib/smtp-pool";
import { isUndeliverableRecipient } from "@/lib/email-recipient-policy";
import { scrubString } from "@/lib/sentry-scrub";

export interface EmailOptions {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
  /** Overrides SMTP_REPLY_TO, for emails that ask for a reply. */
  replyTo?: string;
}

export interface MultiRecipientEmailOptions {
  recipients: string[];
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
}

export interface MultiRecipientResult {
  sentCount: number;
  failedAddresses: string[];
  errors: Record<string, string>;
  /** On a domain that cannot receive mail; never handed to SMTP. */
  skippedAddresses: string[];
  /** A failed send may still have gone out, so sending it again could duplicate it. */
  maybeDelivered?: boolean;
  /** The mail server itself failed, so the next email would fail too. */
  serverFailed?: boolean;
}

type SmtpConfigError = { error: string };

/** Scrubbed, as it is logged and shown to users: it can name the mail server or quote the rejected address. */
const smtpErrorText = (error: unknown) => scrubString(error instanceof Error ? error.message : String(error));

function buildSmtpConfig(): SMTPPool.Options | SmtpConfigError {
  const smtpHost = process.env.SMTP_HOST;
  const smtpPort = parseInt(process.env.SMTP_PORT || "587");
  const smtpUser = process.env.SMTP_USER;
  const smtpPassword = process.env.SMTP_PASSWORD;
  const smtpSecure = process.env.SMTP_SECURE === "true";
  const hasSmtpUser = Boolean(smtpUser);
  const hasSmtpPassword = Boolean(smtpPassword);

  if (!smtpHost) {
    return { error: "SMTP not configured (missing environment variable: SMTP_HOST)" };
  }
  if (hasSmtpUser !== hasSmtpPassword) {
    return { error: "SMTP authentication is partially configured (set both SMTP_USER and SMTP_PASSWORD, or leave both unset)" };
  }
  if (!process.env.SMTP_FROM_EMAIL) {
    return { error: "SMTP sender not configured (missing SMTP_FROM_EMAIL)" };
  }

  return {
    pool: true,
    maxConnections: 5,
    maxMessages: 100,
    host: smtpHost,
    port: smtpPort,
    secure: smtpSecure,
    ...(hasSmtpUser && hasSmtpPassword
      ? { auth: { user: smtpUser, pass: smtpPassword } }
      : {}),
    tls: {
      rejectUnauthorized: true,
      minVersion: "TLSv1.2" as const, // Required for ZeptoMail and security best practices
    },
    connectionTimeout: 10000,
    greetingTimeout: 5000,
    socketTimeout: 30000,
  };
}

/** Failures meaning the server is unreachable: the next recipient would only wait again. */
const CONNECTION_ERROR_CODES = new Set([
  "ECONNECTION", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ESOCKET",
  "EDNS", "ENOTFOUND", "EHOSTUNREACH", "EGREETING", "EAUTH", "ETLS",
]);

const isServerFailure = (error: unknown) => CONNECTION_ERROR_CODES.has((error as { code?: string } | undefined)?.code ?? "");

/** True only when the message certainly did not go out; a connection lost mid-send may have delivered it. */
function wasNotDelivered(error: unknown): boolean {
  const { responseCode, code, message } = (error ?? {}) as { responseCode?: number; code?: string; message?: string };
  if (typeof responseCode === "number" && responseCode >= 400) return true;
  // EMESSAGE: refused by the server, or before sending for its size.
  if (["EDNS", "EAUTH", "ENOAUTH", "EENVELOPE", "EMESSAGE", "ETLS"].includes(code ?? "")) return true;
  // A failed TLS handshake comes as ESOCKET with OpenSSL's text; its other errors can also come mid-send. "retries after" is nodemailer's pool giving up on a
  // message it never handed over.
  return /^connect |ECONNREFUSED|ENOTFOUND|Greeting never received|Connection timeout|retries after connection was closed|certificate|wrong version number|handshake failure|unsupported protocol|alert protocol version|before secure TLS connection/.test(message ?? "");
}

/**
 * From/Reply-To for every message. The display name is SMTP_FROM_NAME, or "Supercheck" so app and worker
 * mail always shows the same sender, unless SMTP_FROM_EMAIL already carries one ("Name <a@b.c>"); SMTP_REPLY_TO is optional.
 */
export function smtpSender(env: NodeJS.ProcessEnv = process.env): {
  from: string | { name: string; address: string };
  replyTo?: string;
} {
  const address = env.SMTP_FROM_EMAIL!;
  const name = env.SMTP_FROM_NAME?.trim() || "Supercheck";
  return {
    from: !address.includes("<") ? { name, address } : address,
    ...(env.SMTP_REPLY_TO?.trim() ? { replyTo: env.SMTP_REPLY_TO.trim() } : {}),
  };
}

/** True when SMTP is fully configured; without it deletion confirmations happen in the app and no mail is attempted. */
export function isEmailConfigured(): boolean {
  return !("error" in buildSmtpConfig());
}

export class EmailService {
  private static instance: EmailService;
  private transporter?: Transporter;
  private transporterKey?: string;

  public static getInstance(): EmailService {
    if (!EmailService.instance) {
      EmailService.instance = new EmailService();
    }
    return EmailService.instance;
  }

  /** One pooled transporter, rebuilt only when the SMTP env changes. */
  private getTransporter(): Transporter | SmtpConfigError {
    const config = buildSmtpConfig();
    if ("error" in config) return config;
    const key = JSON.stringify(config);
    if (!this.transporter || this.transporterKey !== key) {
      try {
        this.transporter?.close?.();
      } catch {
        // closing a dead pool must never block sending
      }
      this.transporter = nodemailer.createTransport(config);
      this.transporterKey = key;
    }
    return this.transporter;
  }

  /**
   * Send a single email via SMTP.
   */
  async sendEmail(
    options: EmailOptions
  ): Promise<{ success: boolean; message: string; error?: string; skipped?: boolean; notDelivered?: boolean; serverFailed?: boolean }> {
    // Reserved/blocked domains only bounce (and bounces get the SMTP account blocked); treat as done.
    // `skipped` lets flows that need real delivery (verification links) tell it from a send.
    if (isUndeliverableRecipient(options.to)) {
      return { success: true, skipped: true, message: "Skipped: recipient domain does not accept email" };
    }
    const transporter = this.getTransporter();
    if ("error" in transporter) {
      return { success: false, message: "", error: transporter.error, notDelivered: true };
    }
    const sender = smtpSender();

    try {
      await transporter.sendMail({
        ...sender,
        to: options.to,
        subject: options.subject,
        text: options.text,
        html: options.html,
        headers: options.headers,
        ...(options.replyTo ? { replyTo: options.replyTo } : {}),
      });
      return { success: true, message: "Email sent successfully via SMTP" };
    } catch (error) {
      return {
        success: false,
        message: "",
        error: smtpErrorText(error),
        notDelivered: wasNotDelivered(error),
        serverFailed: isServerFailure(error),
      };
    }
  }

  /**
   * Send the same email to multiple recipients sequentially over the pooled
   * transporter. Returns per-address success/failure so callers can report
   * partial delivery (e.g. one bad address doesn't block the rest). After a
   * connection-level failure the remaining recipients fail fast with the same
   * error instead of each waiting out a timeout.
   */
  async sendEmailToMultiple(
    options: MultiRecipientEmailOptions
  ): Promise<MultiRecipientResult> {
    // Reserved/blocked domains are skipped: neither sent nor failed, so callers don't retry them.
    const deliverable = options.recipients.filter((r) => !isUndeliverableRecipient(r));
    const skippedAddresses = options.recipients.filter((r) => isUndeliverableRecipient(r));
    if (deliverable.length === 0) {
      return { sentCount: 0, failedAddresses: [], errors: {}, skippedAddresses };
    }
    const transporter = this.getTransporter();
    if ("error" in transporter) {
      return {
        sentCount: 0,
        failedAddresses: [...deliverable],
        errors: Object.fromEntries(deliverable.map((r) => [r, transporter.error])),
        skippedAddresses,
      };
    }
    const sender = smtpSender();

    let sentCount = 0;
    const failedAddresses: string[] = [];
    const errors: Record<string, string> = {};
    let connectionError: string | undefined;
    let maybeDelivered = false;

    for (const recipient of deliverable) {
      if (connectionError) {
        failedAddresses.push(recipient);
        errors[recipient] = connectionError;
        continue;
      }
      try {
        await transporter.sendMail({
          ...sender,
          to: recipient,
          subject: options.subject,
          text: options.text,
          html: options.html,
          ...(options.replyTo ? { replyTo: options.replyTo } : {}),
        });
        sentCount++;
      } catch (error) {
        const msg = smtpErrorText(error);
        failedAddresses.push(recipient);
        errors[recipient] = msg;
        if (!wasNotDelivered(error)) maybeDelivered = true;
        if (isServerFailure(error)) connectionError = msg;
      }
    }

    return {
      sentCount, failedAddresses, errors, skippedAddresses,
      ...(maybeDelivered ? { maybeDelivered } : {}),
      ...(connectionError ? { serverFailed: true } : {}),
    };
  }
}
