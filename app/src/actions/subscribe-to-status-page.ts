"use server";

import { headers } from "next/headers";
import { validateWebhookUrlString } from "@/lib/url-validator";
import { getClientIP } from "@/lib/session-security";
import { allowStatusPageSubscription } from "@/lib/status-page-subscription-rate-limit";
import { db } from "@/utils/db";
import {
  statusPages,
  statusPageSubscribers,
  statusPageComponents,
  statusPageComponentSubscriptions,
  statusPageIncidentSubscriptions,
  incidents,
} from "@/db/schema";
import { eq, and, or, lt, inArray, isNull, isNotNull, count, sql } from "drizzle-orm";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { EmailService } from "@/lib/email-service";
import { renderStatusPageVerificationEmail } from "@/lib/email-renderer";
import { statusPageEmailLogoUrl } from "@/lib/incident-notifications/status-page-email-logo";
import { generateWebhookSecret } from "@/lib/webhook-utils";
import { encryptWebhookSecret, hashVerificationToken } from "@/lib/subscriber-tokens";
import { ensurePendingWebhookSecret } from "@/lib/pending-webhook-secret";
import { deliverSlackText, escapeSlackText } from "@/lib/slack-delivery.service";
import { sendWebhookChallenge } from "@/lib/incident-notifications/webhook-verification";
import { checkSubscriberLimit } from "@/lib/middleware/plan-enforcement";
import { insertWithinPlanLimit } from "@/lib/middleware/plan-limit-lock";
import { emailAppUrl } from "@/emails/base-layout";

const subscribeSchema = z.union([
  // Email subscription
  z.object({
    statusPageId: z.string().guid(),
    email: z.string().trim().toLowerCase().email("Please enter a valid email address"),
    subscribeToAllComponents: z.boolean().default(true),
    selectedComponentIds: z.array(z.string().guid()).max(100).optional(),
    subscribeToAllIncidents: z.boolean().default(true),
    selectedIncidentIds: z.array(z.string().guid()).max(100).optional(),
    subscriptionMode: z.literal("email").optional().default("email"),
  }),
  // Webhook subscription
  z.object({
    statusPageId: z.string().guid(),
    endpoint: z.string().url("Please enter a valid webhook URL"),
    subscriptionMode: z.literal("webhook"),
    description: z.string().max(500).optional(),
    subscribeToAllComponents: z.boolean().default(true),
    selectedComponentIds: z.array(z.string().guid()).max(100).optional(),
    subscribeToAllIncidents: z.boolean().default(true),
    selectedIncidentIds: z.array(z.string().guid()).max(100).optional(),
  }),
  // Slack subscription
  z.object({
    statusPageId: z.string().guid(),
    endpoint: z.string().url("Please enter a valid Slack webhook URL"),
    subscriptionMode: z.literal("slack"),
    subscribeToAllComponents: z.boolean().default(true),
    selectedComponentIds: z.array(z.string().guid()).max(100).optional(),
    subscribeToAllIncidents: z.boolean().default(true),
    selectedIncidentIds: z.array(z.string().guid()).max(100).optional(),
  }),
]);

/**
 * Error text safe for logs. Driver errors echo the failing query's parameters (webhook/Slack URLs,
 * subscriber emails), and mail errors echo recipient addresses, so only the type and code are kept.
 */
function safeErrorLabel(error: unknown): string {
  if (typeof error === "string") return "error";
  const e = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return `${typeof e?.name === "string" ? e.name : "Error"}${typeof code === "string" ? ` (${code})` : ""}`;
}

const VERIFICATION_RESEND_COOLDOWN_MS = 5 * 60 * 1000; // matches the owner-side resend limit

type SubscribeInput = z.input<typeof subscribeSchema>;
type SubscribeValidatedInput = z.output<typeof subscribeSchema>;

const generateHexToken = (byteLength = 32) =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(byteLength)),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");

// Helper function to send verification email
async function sendVerificationEmail(params: {
  email: string;
  statusPageName: string;
  verificationToken: string;
  subdomain: string;
  language?: string;
  transactionalLogo?: string | null;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const emailService = EmailService.getInstance();

    // Construct verification URL
    const baseUrl = emailAppUrl();
    const verificationUrl = `${baseUrl}/status/verify/${params.verificationToken}`;

    // Render email using react-email template
    const emailContent = await renderStatusPageVerificationEmail({
      verificationUrl,
      statusPageName: params.statusPageName,
      language: params.language,
      logoUrl: statusPageEmailLogoUrl(params.transactionalLogo),
    });

    const result = await emailService.sendEmail({
      to: params.email,
      subject: emailContent.subject,
      text: emailContent.text,
      html: emailContent.html,
    });

    if (!result.success || result.skipped) {
      console.error("Failed to send verification email");
      return { success: false, error: result.error ?? result.message };
    }

    return { success: true };
  } catch (error) {
    console.error("Error sending verification email:", safeErrorLabel(error));
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error"
    };
  }
}

/**
 * Slack webhooks cannot echo a token, so the proof is a link posted into the channel: only someone who can
 * read that channel can open it. The link uses the same verification route (24h, plan-limit check) as email.
 */
async function postSlackVerification(endpoint: string, statusPageName: string, token: string) {
  return deliverSlackText(
    endpoint,
    `Someone asked to send incident updates for "${escapeSlackText(statusPageName)}" to this channel. To confirm, open ${emailAppUrl()}/status/verify/${token} (valid for 24 hours). If this was not you, ignore this message.`,
  );
}

async function enforceSubscriberLimit(params: {
  statusPageId: string;
  organizationId: string | null;
}) {
  if (!params.organizationId) {
    return { allowed: true as const };
  }

  const [subscriberCountResult] = await db
    .select({ value: count() })
    .from(statusPageSubscribers)
    .where(
      and(
        eq(statusPageSubscribers.statusPageId, params.statusPageId),
        isNull(statusPageSubscribers.purgeAt),
        isNotNull(statusPageSubscribers.verifiedAt)
      )
    );

  const currentSubscriberCount = subscriberCountResult?.value ?? 0;

  return checkSubscriberLimit(params.organizationId, currentSubscriberCount);
}

/**
 * Insert an immediately-verified subscriber (webhook/Slack) without letting
 * concurrent requests exceed the per-status-page subscriber limit.
 */
async function insertVerifiedSubscriberWithinLimit(params: {
  statusPageId: string;
  organizationId: string | null;
  values: typeof statusPageSubscribers.$inferInsert;
}) {
  const insert = async (executor: Pick<typeof db, "insert">) => {
    const [row] = await executor
      .insert(statusPageSubscribers)
      .values(params.values)
      .returning();
    return row;
  };

  if (!params.organizationId) {
    return { ok: true as const, row: await insert(db) };
  }

  return insertWithinPlanLimit({
    organizationId: params.organizationId,
    resource: "subscribers",
    lockKey: params.statusPageId,
    check: checkSubscriberLimit,
    countRows: async (tx) => {
      const [row] = await tx
        .select({ value: count() })
        .from(statusPageSubscribers)
        .where(
          and(
            eq(statusPageSubscribers.statusPageId, params.statusPageId),
            isNull(statusPageSubscribers.purgeAt),
            isNotNull(statusPageSubscribers.verifiedAt)
          )
        );
      return row?.value ?? 0;
    },
    insert,
  });
}

function subscriberLimitFailure(
  result: { ok: false; busy?: true; check?: { error?: string } }
) {
  return {
    success: false as const,
    message: result.busy
      ? "Too many concurrent requests. Please retry shortly."
      : result.check?.error || "Subscriber limit reached for this status page.",
  };
}

async function syncComponentSubscriptions(params: {
  executor?: Pick<typeof db, "delete" | "select" | "insert">;
  /** Abort when a requested id no longer exists: saving fewer rows than asked would widen the scope to "all". */
  strict?: boolean;
  subscriberId: string;
  statusPageId: string;
  subscribeToAllComponents?: unknown;
  selectedComponentIds?: unknown;
}) {
  // Reset existing component-level subscriptions for idempotent updates
  await (params.executor ?? db)
    .delete(statusPageComponentSubscriptions)
    .where(eq(statusPageComponentSubscriptions.subscriberId, params.subscriberId));

  const subscribeToAll =
    params.subscribeToAllComponents === undefined
      ? true
      : Boolean(params.subscribeToAllComponents);

  const selectedComponentIds = Array.isArray(params.selectedComponentIds)
    ? params.selectedComponentIds.filter(
      (id): id is string => typeof id === "string"
    )
    : [];

  if (subscribeToAll || selectedComponentIds.length === 0) {
    return;
  }

  // Only persist component subscriptions that belong to this status page
  const validComponents = await (params.executor ?? db)
    .select({ id: statusPageComponents.id })
    .from(statusPageComponents)
    .where(
      and(
        eq(statusPageComponents.statusPageId, params.statusPageId),
        inArray(statusPageComponents.id, selectedComponentIds)
      )
    );

  if (params.strict && validComponents.length !== new Set(selectedComponentIds).size) {
    throw new Error("A selected component no longer exists");
  }

  if (validComponents.length === 0) {
    return;
  }

  await (params.executor ?? db)
    .insert(statusPageComponentSubscriptions)
    .values(
      validComponents.map((component) => ({
        subscriberId: params.subscriberId,
        componentId: component.id,
        createdAt: new Date(),
      }))
    )
    .onConflictDoNothing();
}

async function syncIncidentSubscriptions(params: {
  executor?: Pick<typeof db, "delete" | "select" | "insert">;
  /** Abort when a requested id no longer exists: saving fewer rows than asked would widen the scope to "all". */
  strict?: boolean;
  subscriberId: string;
  statusPageId: string;
  subscribeToAllIncidents?: unknown;
  selectedIncidentIds?: unknown;
}) {
  // Reset existing incident-level subscriptions for idempotent updates
  await (params.executor ?? db)
    .delete(statusPageIncidentSubscriptions)
    .where(eq(statusPageIncidentSubscriptions.subscriberId, params.subscriberId));

  const subscribeToAll =
    params.subscribeToAllIncidents === undefined
      ? true
      : Boolean(params.subscribeToAllIncidents);

  const selectedIncidentIds = Array.isArray(params.selectedIncidentIds)
    ? params.selectedIncidentIds.filter(
      (id): id is string => typeof id === "string"
    )
    : [];

  if (subscribeToAll || selectedIncidentIds.length === 0) {
    return;
  }

  // Only persist incident subscriptions that belong to this status page
  const validIncidents = await (params.executor ?? db)
    .select({ id: incidents.id })
    .from(incidents)
    .where(
      and(
        eq(incidents.statusPageId, params.statusPageId),
        inArray(incidents.id, selectedIncidentIds)
      )
    );

  if (params.strict && validIncidents.length !== new Set(selectedIncidentIds).size) {
    throw new Error("A selected incident no longer exists");
  }

  if (validIncidents.length === 0) {
    return;
  }

  await (params.executor ?? db)
    .insert(statusPageIncidentSubscriptions)
    .values(
      validIncidents.map((incident) => ({
        subscriberId: params.subscriberId,
        incidentId: incident.id,
        createdAt: new Date(),
      }))
    )
    .onConflictDoNothing();
}

function isIncidentInterestRequested(params: {
  rawInput: SubscribeInput;
  validatedInput: SubscribeValidatedInput;
}) {
  const hasExplicitAllToggle = Object.prototype.hasOwnProperty.call(
    params.rawInput,
    "subscribeToAllIncidents"
  );
  const hasExplicitSelectedIncidents = Object.prototype.hasOwnProperty.call(
    params.rawInput,
    "selectedIncidentIds"
  );

  const selectedIncidentIds = Array.isArray(params.validatedInput.selectedIncidentIds)
    ? params.validatedInput.selectedIncidentIds
    : [];

  const subscribeToAllIncidents = Boolean(
    params.validatedInput.subscribeToAllIncidents
  );

  return (
    (hasExplicitAllToggle && subscribeToAllIncidents) ||
    (hasExplicitSelectedIncidents && selectedIncidentIds.length > 0)
  );
}

export async function subscribeToStatusPage(data: SubscribeInput): Promise<{ success: boolean; message: string; requiresVerification?: boolean; subscriberId?: string }> {
  try {
    // Validate input
    const validatedData = subscribeSchema.parse(data);
    if (!await allowStatusPageSubscription(getClientIP(await headers()), validatedData.statusPageId)) {
      return { success: false, message: "Too many subscription requests. Please try again later." };
    }

    if (validatedData.subscribeToAllComponents === false && !validatedData.selectedComponentIds?.length && !validatedData.selectedIncidentIds?.length) return { success: false, message: "Choose at least one component or incident." };

    // Check if status page exists and is published
    const statusPage = await db.query.statusPages.findFirst({
      where: eq(statusPages.id, validatedData.statusPageId),
    });

    if (!statusPage) {
      return {
        success: false,
        message: "Status page not found",
      };
    }

    if (statusPage.status !== "published") {
      return {
        success: false,
        message: "This status page is not currently accepting subscriptions",
      };
    }

    if (validatedData.selectedComponentIds?.length) {
      const selected = await db.select({ id: statusPageComponents.id }).from(statusPageComponents).where(and(eq(statusPageComponents.statusPageId, statusPage.id), eq(statusPageComponents.showcase, true), inArray(statusPageComponents.id, validatedData.selectedComponentIds)));
      if (selected.length !== new Set(validatedData.selectedComponentIds).size) return { success: false, message: "A selected component is unavailable." };
    }
    // An empty incident list means "every incident", so a vanished one must not widen the subscription.
    if (validatedData.selectedIncidentIds?.length) {
      const selected = await db.select({ id: incidents.id }).from(incidents).where(and(eq(incidents.statusPageId, statusPage.id), inArray(incidents.id, validatedData.selectedIncidentIds)));
      if (selected.length !== new Set(validatedData.selectedIncidentIds).size) return { success: false, message: "This incident is no longer available." };
    }

    // Respect page-level subscription toggle
    if (!statusPage.allowPageSubscribers) {
      return {
        success: false,
        message: "Subscriptions are disabled for this status page",
      };
    }

    const incidentInterestRequested = isIncidentInterestRequested({
      rawInput: data,
      validatedInput: validatedData,
    });

    if (!statusPage.allowIncidentSubscribers && incidentInterestRequested) {
      return {
        success: false,
        message: "Incident subscriptions are disabled for this status page",
      };
    }

    const normalizedIncidentSelection = statusPage.allowIncidentSubscribers
      ? {
          subscribeToAllIncidents: validatedData.subscribeToAllIncidents,
          selectedIncidentIds: validatedData.selectedIncidentIds,
        }
      : {
          subscribeToAllIncidents: false,
          selectedIncidentIds: [],
        };

    const subscriptionData = {
      ...validatedData,
      ...normalizedIncidentSelection,
    };

    // Determine subscription mode and check permissions
    const mode = subscriptionData.subscriptionMode || "email";

    if (mode === "email" && !statusPage.allowEmailSubscribers) {
      return {
        success: false,
        message: "Email subscriptions are not enabled for this status page",
      };
    }

    if (mode === "webhook" && !statusPage.allowWebhookSubscribers) {
      return {
        success: false,
        message: "Webhook subscriptions are not enabled for this status page",
      };
    }

    if (mode === "slack" && !statusPage.allowSlackSubscribers) {
      return {
        success: false,
        message: "Slack subscriptions are not enabled for this status page",
      };
    }

    // Handle email subscription
    if (mode === "email") {
      const emailData = subscriptionData as Extract<typeof subscriptionData, { subscriptionMode?: "email" }>;
      return await handleEmailSubscription(emailData, statusPage);
    }

    // Handle webhook subscription
    if (mode === "webhook") {
      const webhookData = subscriptionData as Extract<typeof subscriptionData, { subscriptionMode: "webhook" }>;
      return await handleWebhookSubscription(webhookData, statusPage);
    }

    // Handle Slack subscription
    if (mode === "slack") {
      const slackData = subscriptionData as Extract<typeof subscriptionData, { subscriptionMode: "slack" }>;
      return await handleSlackSubscription(slackData, statusPage);
    }

    return {
      success: false,
      message: "Invalid subscription mode",
    };
  } catch (error) {
    console.error("Error subscribing to status page:", safeErrorLabel(error));

    if (error instanceof z.ZodError) {
      return {
        success: false,
        message: error.issues[0]?.message || "Invalid input",
      };
    }

    return {
      success: false,
      message: "An unexpected error occurred",
    };
  }
}

// Handle email subscription
async function handleEmailSubscription(
  data: Record<string, unknown>,
  statusPage: Record<string, unknown>
) {
  // Check if email is already subscribed (including unsubscribed with purgeAt)
  const existingSubscriber = await db.query.statusPageSubscribers.findFirst({
    where: (subscribers, { and, eq }) =>
      and(
        eq(subscribers.statusPageId, statusPage.id as string),
        sql`lower(${subscribers.email}) = ${data.email as string}`
      ),
  });

  if (existingSubscriber) {
    // FIX: Allow resubscription if user was previously unsubscribed (purgeAt is set)
    if (existingSubscriber.purgeAt) {
      const limitCheck = await enforceSubscriberLimit({
        statusPageId: statusPage.id as string,
        organizationId: statusPage.organizationId as string | null,
      });

      if (!limitCheck.allowed) {
        return {
          success: false,
          message:
            limitCheck.error ||
            "Subscriber limit reached for this status page.",
        };
      }

      // Reactivate unsubscribed user - clear purgeAt and issue new tokens
      const newVerificationToken = generateHexToken();

      // Claim the row against the state we read, so concurrent reactivations cannot each rotate and send.
      const reactivated = await db
        .update(statusPageSubscribers)
        .set({
          verificationTokenHash: hashVerificationToken(newVerificationToken),
          verificationToken: null,
          purgeAt: null, // Clear unsubscribe status
          verifiedAt: null, // Require re-verification
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(statusPageSubscribers.id, existingSubscriber.id),
            isNotNull(statusPageSubscribers.purgeAt),
            existingSubscriber.verificationTokenHash
              ? eq(statusPageSubscribers.verificationTokenHash, existingSubscriber.verificationTokenHash)
              : isNull(statusPageSubscribers.verificationTokenHash),
          ),
        )
        .returning({ id: statusPageSubscribers.id });
      if (reactivated.length === 0) {
        return {
          success: true,
          message: "A verification email was sent recently. Please check your inbox.",
          requiresVerification: true,
        };
      }

      // Send verification email
      const emailResult = await sendVerificationEmail({
        email: data.email as string,
        statusPageName: statusPage.name as string,
        verificationToken: newVerificationToken,
        subdomain: statusPage.subdomain as string,
        language: (statusPage.language as string) ?? "en",
        transactionalLogo: statusPage.transactionalLogo as string | null,
      });

      if (!emailResult.success) {
        console.error("Email sending failed");
        // Put the row back (unless a newer request rotated it), so a retry is not held by the resend cooldown.
        await db
          .update(statusPageSubscribers)
          .set({
            verificationTokenHash: existingSubscriber.verificationTokenHash,
            verificationToken: existingSubscriber.verificationToken,
            verifiedAt: existingSubscriber.verifiedAt,
            purgeAt: existingSubscriber.purgeAt,
            updatedAt: existingSubscriber.updatedAt,
          })
          .where(
            and(
              eq(statusPageSubscribers.id, existingSubscriber.id),
              eq(statusPageSubscribers.verificationTokenHash, hashVerificationToken(newVerificationToken)),
              isNull(statusPageSubscribers.verifiedAt), // never undo a subscriber who verified after a slow send
            ),
          );
        return {
          success: false,
          message: "Failed to send verification email. Please try again later or contact support.",
        };
      }

      await syncComponentSubscriptions({
        subscriberId: existingSubscriber.id,
        statusPageId: statusPage.id as string,
        subscribeToAllComponents: data.subscribeToAllComponents,
        selectedComponentIds: data.selectedComponentIds,
      });

      await syncIncidentSubscriptions({
        subscriberId: existingSubscriber.id,
        statusPageId: statusPage.id as string,
        subscribeToAllIncidents: data.subscribeToAllIncidents,
        selectedIncidentIds: data.selectedIncidentIds,
      });

      return {
        success: true,
        message: "Welcome back! Please check your email to verify your subscription.",
        requiresVerification: true,
      };
    }
    
    if (existingSubscriber.verifiedAt) {
      // Changing a verified subscriber's scope would let anyone who knows the address edit it,
      // and a distinct reply would reveal who is subscribed, so the wording stays neutral.
      return {
        success: true,
        message:
          "Please check your email. If you are already subscribed, use the unsubscribe link in your notification emails.",
        requiresVerification: true,
      };
    } else {
      // Anyone can submit this address, so cap resends (a new token invalidates the previous email).
      // The cooldown check and the token rotation are one UPDATE, so concurrent requests cannot each rotate and send.
      const newVerificationToken = generateHexToken();
      const claimed = await db
        .update(statusPageSubscribers)
        .set({
          verificationTokenHash: hashVerificationToken(newVerificationToken),
          verificationToken: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(statusPageSubscribers.id, existingSubscriber.id),
            or(
              isNull(statusPageSubscribers.updatedAt),
              lt(statusPageSubscribers.updatedAt, new Date(Date.now() - VERIFICATION_RESEND_COOLDOWN_MS)),
            ),
          ),
        )
        .returning({ id: statusPageSubscribers.id });
      if (claimed.length === 0) {
        return {
          success: true,
          message: "A verification email was sent recently. Please check your inbox.",
          requiresVerification: true,
        };
      }

      // Send verification email
      const emailResult = await sendVerificationEmail({
        email: data.email as string,
        statusPageName: statusPage.name as string,
        verificationToken: newVerificationToken,
        subdomain: statusPage.subdomain as string,
        language: (statusPage.language as string) ?? "en",
        transactionalLogo: statusPage.transactionalLogo as string | null,
      });

      if (!emailResult.success) {
        console.error("Email sending failed");
        // Put the row back (unless a newer request rotated it), so a retry is not held by the resend cooldown.
        await db
          .update(statusPageSubscribers)
          .set({
            verificationTokenHash: existingSubscriber.verificationTokenHash,
            verificationToken: existingSubscriber.verificationToken,
            updatedAt: existingSubscriber.updatedAt,
          })
          .where(
            and(
              eq(statusPageSubscribers.id, existingSubscriber.id),
              eq(statusPageSubscribers.verificationTokenHash, hashVerificationToken(newVerificationToken)),
              isNull(statusPageSubscribers.verifiedAt), // never undo a subscriber who verified after a slow send
            ),
          );
        return {
          success: false,
          message: "Failed to send verification email. Please try again later or contact support.",
        };
      }

      await syncComponentSubscriptions({
        subscriberId: existingSubscriber.id,
        statusPageId: statusPage.id as string,
        subscribeToAllComponents: data.subscribeToAllComponents,
        selectedComponentIds: data.selectedComponentIds,
      });

      await syncIncidentSubscriptions({
        subscriberId: existingSubscriber.id,
        statusPageId: statusPage.id as string,
        subscribeToAllIncidents: data.subscribeToAllIncidents,
        selectedIncidentIds: data.selectedIncidentIds,
      });

      return {
        success: true,
        message:
          "A new verification email has been sent. Please check your inbox.",
        requiresVerification: true,
      };
    }
  }

  const limitCheck = await enforceSubscriberLimit({
    statusPageId: statusPage.id as string,
    organizationId: statusPage.organizationId as string | null,
  });

  if (!limitCheck.allowed) {
    return {
      success: false,
      message:
        limitCheck.error ||
        "Subscriber limit reached for this status page.",
    };
  }

  // Generate secure tokens
  const verificationToken = generateHexToken();

  // Create subscriber
  const [subscriber] = await db
    .insert(statusPageSubscribers)
    .values({
      statusPageId: statusPage.id as string,
      email: data.email as string,
      mode: "email",
      verificationTokenHash: hashVerificationToken(verificationToken),
      skipConfirmationNotification: false,
      verifiedAt: null, // Will be set after verification
      createdAt: new Date(),
      updatedAt: new Date(),
    })
      .returning();

  await syncComponentSubscriptions({
    subscriberId: subscriber.id,
    statusPageId: statusPage.id as string,
    subscribeToAllComponents: data.subscribeToAllComponents,
    selectedComponentIds: data.selectedComponentIds,
  });

  await syncIncidentSubscriptions({
    subscriberId: subscriber.id,
    statusPageId: statusPage.id as string,
    subscribeToAllIncidents: data.subscribeToAllIncidents,
    selectedIncidentIds: data.selectedIncidentIds,
  });

  // Send verification email
  const emailResult = await sendVerificationEmail({
    email: data.email as string,
    statusPageName: statusPage.name as string,
    verificationToken,
    subdomain: statusPage.subdomain as string,
    language: (statusPage.language as string) ?? "en",
    transactionalLogo: statusPage.transactionalLogo as string | null,
  });

  if (!emailResult.success) {
    console.error("Email sending failed");
    // Drop the unverified row we just inserted, so a retry is not held by the resend cooldown.
    await db
      .delete(statusPageSubscribers)
      .where(
        and(
          eq(statusPageSubscribers.id, subscriber.id),
          eq(statusPageSubscribers.verificationTokenHash, hashVerificationToken(verificationToken)),
          isNull(statusPageSubscribers.verifiedAt),
        ),
      );
    return {
      success: false,
      message: "Failed to send verification email. Please try again later or contact support.",
    };
  }

  // Revalidate the public page
  revalidatePath(`/status/${statusPage.id as string}`);

  return {
    success: true,
    message:
      "Subscription successful! Please check your email to verify your subscription.",
    requiresVerification: true,
    subscriberId: subscriber.id,
  };
}

// Handle webhook subscription
async function handleWebhookSubscription(
  data: Record<string, unknown>,
  statusPage: Record<string, unknown>
) {
  try {
    const endpoint = data.endpoint as string;

    // SECURITY: Validate webhook URL for SSRF protection
    // Same check as delivery-time (HTTPS, public host, no credentials); delivery also pins DNS.
    const ssrfCheck = validateWebhookUrlString(endpoint);
    if (!ssrfCheck.valid) {
      return {
        success: false,
        message: ssrfCheck.error || "Invalid webhook URL",
      };
    }

    // Check if webhook already exists
    const existingSubscriber = await db.query.statusPageSubscribers.findFirst({
      where: (subscribers, { and, eq }) =>
        and(
          eq(subscribers.statusPageId, statusPage.id as string),
          eq(subscribers.endpoint, data.endpoint as string),
          eq(subscribers.mode, "webhook")
        ),
    });

    // Resubscribing a healthy, active endpoint is a no-op; a quarantined one
    // is re-enabled below, and one in its unsubscribe grace period is revived.
    if (
      existingSubscriber &&
      existingSubscriber.verifiedAt &&
      !existingSubscriber.purgeAt &&
      !existingSubscriber.quarantinedAt
    ) {
      return {
        success: false,
        message: "This webhook endpoint is already subscribed to updates",
      };
    }

    // Retry verification for an existing pending, quarantined or unsubscribed webhook.
    if (existingSubscriber) {
      // Only a never-verified row has no legitimate owner yet (squatting); a quarantined or unsubscribed row
      // keeps its stored secret, so an anonymous caller can neither learn a new one nor invalidate the owner's.
      const neverVerified =
        !existingSubscriber.verifiedAt && !existingSubscriber.purgeAt && !existingSubscriber.quarantinedAt;
      const claimedAt = new Date();
      // Anyone can submit this URL, so the cooldown check and the update are one atomic statement. A row that
      // was verified before keeps its verification, quarantine and unsubscribe state until the challenge passes.
      const claimed = await db
        .update(statusPageSubscribers)
        .set({
          ...(neverVerified ? { verifiedAt: null, webhookFailures: 0 } : {}),
          updatedAt: claimedAt,
        })
        .where(
          and(
            eq(statusPageSubscribers.id, existingSubscriber.id),
            // Never-verified rows only: a row that gained verification, purge or quarantine meanwhile is not rewritten.
            ...(neverVerified
              ? [isNull(statusPageSubscribers.verifiedAt), isNull(statusPageSubscribers.purgeAt), isNull(statusPageSubscribers.quarantinedAt)]
              : []),
            or(
              isNull(statusPageSubscribers.updatedAt),
              lt(statusPageSubscribers.updatedAt, new Date(Date.now() - VERIFICATION_RESEND_COOLDOWN_MS)),
            ),
          ),
        )
        .returning({ id: statusPageSubscribers.id });
      if (claimed.length === 0) {
        return { success: false, message: "This endpoint was submitted recently. Please try again in a few minutes." };
      }

      // The stored secret goes only to the endpoint in the challenge; the caller never sees it. A new one is saved first.
      const rotatedSecret = neverVerified ? await ensurePendingWebhookSecret(existingSubscriber) : null;

      const syncSelections = async (executor?: Pick<typeof db, "delete" | "select" | "insert">) => {
        await syncComponentSubscriptions({
          executor,
          strict: Boolean(executor),
          subscriberId: existingSubscriber.id,
          statusPageId: statusPage.id as string,
          subscribeToAllComponents: data.subscribeToAllComponents,
          selectedComponentIds: data.selectedComponentIds,
        });
        await syncIncidentSubscriptions({
          executor,
          strict: Boolean(executor),
          subscriberId: existingSubscriber.id,
          statusPageId: statusPage.id as string,
          subscribeToAllIncidents: data.subscribeToAllIncidents,
          selectedIncidentIds: data.selectedIncidentIds,
        });
      };
      // A never-verified row delivers nothing yet; for any other row the saved selection changes only after the proof.
      if (neverVerified) await syncSelections();

      const challenge = await sendWebhookChallenge({
        subscriberId: existingSubscriber.id,
        endpoint: endpoint,
        statusPageId: statusPage.id as string,
        resume: !neverVerified,
        expectedUpdatedAt: claimedAt,
        ...(rotatedSecret ? { webhookSecret: rotatedSecret } : {}),
        // Activation and the new scope commit together: a retired row has no scope rows, which means "all events".
        onActivate: neverVerified ? undefined : (executor) => syncSelections(executor),
      });
      return {
        success: true,
        requiresVerification: !challenge.verified,
        message: challenge.verified
          ? "Webhook subscription verified and updated successfully"
          : neverVerified
            ? `Webhook subscription saved, but endpoint verification failed: ${challenge.error}. Resend the challenge from Subscribers once the endpoint is ready.`
            : `The endpoint did not confirm the verification (${challenge.error}). Try again in a few minutes.`,
        subscriberId: existingSubscriber.id,
      };
    }

    // Generate secure tokens
    const webhookSecret = generateWebhookSecret();

    // Create the webhook subscriber pending proof of endpoint ownership.
    const inserted = await insertVerifiedSubscriberWithinLimit({
      statusPageId: statusPage.id as string,
      organizationId: statusPage.organizationId as string | null,
      values: {
        statusPageId: statusPage.id as string,
        endpoint: data.endpoint as string,
        mode: "webhook",
        webhookSecretEncrypted: encryptWebhookSecret(webhookSecret), // for HMAC signing; plaintext never stored
        skipConfirmationNotification: false,
        verifiedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    if (!inserted.ok) {
      return subscriberLimitFailure(inserted);
    }
    const subscriber = inserted.row;
    const challenge = await sendWebhookChallenge({
      subscriberId: subscriber.id,
      endpoint,
      statusPageId: statusPage.id as string,
      webhookSecret,
    });

    await syncComponentSubscriptions({
      subscriberId: subscriber.id,
      statusPageId: statusPage.id as string,
      subscribeToAllComponents: data.subscribeToAllComponents,
      selectedComponentIds: data.selectedComponentIds,
    });

    await syncIncidentSubscriptions({
      subscriberId: subscriber.id,
      statusPageId: statusPage.id as string,
      subscribeToAllIncidents: data.subscribeToAllIncidents,
      selectedIncidentIds: data.selectedIncidentIds,
    });

    // Revalidate the public page
    revalidatePath(`/status/${statusPage.id as string}`);

    return {
      success: true,
      requiresVerification: !challenge.verified,
      message: challenge.verified
        ? "Webhook subscription verified! Your endpoint will receive incident notifications."
        : `Webhook subscription saved, but endpoint verification failed: ${challenge.error}. Resend the challenge from Subscribers once the endpoint is ready.`,
      subscriberId: subscriber.id,
    };
  } catch (error) {
    console.error("Error creating webhook subscription:", safeErrorLabel(error));
    return {
      success: false,
      message: "Failed to create webhook subscription. Please try again later.",
    };
  }
}

// Handle Slack subscription
async function handleSlackSubscription(
  data: Record<string, unknown>,
  statusPage: Record<string, unknown>
) {
  try {
    const endpoint = data.endpoint as string;

    // Validate that endpoint is a Slack webhook URL
    try {
      const url = new URL(endpoint);
      if (url.protocol !== "https:" || url.hostname !== "hooks.slack.com") {
        return {
          success: false,
          message: "Invalid Slack webhook URL. Must be an https://hooks.slack.com URL.",
        };
      }
    } catch {
      return {
        success: false,
        message: "Invalid webhook URL format",
      };
    }

    // Check if Slack webhook already exists
    const existingSubscriber = await db.query.statusPageSubscribers.findFirst({
      where: (subscribers, { and, eq }) =>
        and(
          eq(subscribers.statusPageId, statusPage.id as string),
          eq(subscribers.endpoint, endpoint),
          eq(subscribers.mode, "slack")
        ),
    });

    if (
      existingSubscriber &&
      existingSubscriber.verifiedAt &&
      !existingSubscriber.purgeAt &&
      !existingSubscriber.quarantinedAt
    ) {
      return {
        success: false,
        message: "This Slack webhook is already subscribed to updates",
      };
    }

    // Reactivate an existing pending, quarantined or unsubscribed Slack subscription.
    if (existingSubscriber) {
      if (existingSubscriber.purgeAt) {
        // An unsubscribed row no longer counts toward the plan limit, so re-check it.
        const limitCheck = await enforceSubscriberLimit({
          statusPageId: statusPage.id as string,
          organizationId: statusPage.organizationId as string | null,
        });
        if (!limitCheck.allowed) {
          return {
            success: false,
            message: limitCheck.error || "Subscriber limit reached for this status page.",
          };
        }
      }
      // Anyone can submit this URL, so the cooldown check and the update are one atomic statement.
      const token = generateHexToken();
      const claimed = await db
        .update(statusPageSubscribers)
        .set({
          verificationTokenHash: hashVerificationToken(token),
          verificationToken: null,
          verifiedAt: null, // always re-prove channel access
          purgeAt: null,
          quarantinedAt: null,
          webhookFailures: 0,
          updatedAt: new Date(),
        })
        .where(and(
          eq(statusPageSubscribers.id, existingSubscriber.id),
          or(
            isNull(statusPageSubscribers.updatedAt),
            lt(statusPageSubscribers.updatedAt, new Date(Date.now() - VERIFICATION_RESEND_COOLDOWN_MS)),
          ),
        ))
        .returning({ id: statusPageSubscribers.id });
      if (claimed.length === 0) {
        return { success: false, message: "This Slack webhook was submitted recently. Please try again in a few minutes." };
      }

      const posted = await postSlackVerification(endpoint, statusPage.name as string, token);
      if (!posted.success) {
        // Put the row back as it was (unless a newer request rotated it): an unsubscribed row must keep its purge
        // date, or its webhook URL is stored forever, and the old updatedAt lets a retry past the resend cooldown.
        await db
          .update(statusPageSubscribers)
          .set({
            verificationTokenHash: existingSubscriber.verificationTokenHash,
            verificationToken: existingSubscriber.verificationToken,
            verifiedAt: existingSubscriber.verifiedAt,
            purgeAt: existingSubscriber.purgeAt,
            quarantinedAt: existingSubscriber.quarantinedAt,
            webhookFailures: existingSubscriber.webhookFailures,
            updatedAt: existingSubscriber.updatedAt,
          })
          .where(
            and(
              eq(statusPageSubscribers.id, existingSubscriber.id),
              eq(statusPageSubscribers.verificationTokenHash, hashVerificationToken(token)),
              // A timed-out post may still have landed and been confirmed; never un-verify that row.
              isNull(statusPageSubscribers.verifiedAt),
            ),
          );
        return { success: false, message: "Could not post to that Slack webhook. Check the URL and try again." };
      }
      // After the post, so a failed one leaves the row's existing subscription scope untouched.
      await syncComponentSubscriptions({
        subscriberId: existingSubscriber.id,
        statusPageId: statusPage.id as string,
        subscribeToAllComponents: data.subscribeToAllComponents,
        selectedComponentIds: data.selectedComponentIds,
      });

      await syncIncidentSubscriptions({
        subscriberId: existingSubscriber.id,
        statusPageId: statusPage.id as string,
        subscribeToAllIncidents: data.subscribeToAllIncidents,
        selectedIncidentIds: data.selectedIncidentIds,
      });
      return {
        success: true,
        requiresVerification: true,
        message: "Confirmation link posted to your Slack channel. Open it to start receiving notifications.",
        subscriberId: existingSubscriber.id,
      };
    }

    // Create the Slack subscriber pending proof of channel access.
    const verificationToken = generateHexToken();
    const inserted = await insertVerifiedSubscriberWithinLimit({
      statusPageId: statusPage.id as string,
      organizationId: statusPage.organizationId as string | null,
      values: {
        statusPageId: statusPage.id as string,
        endpoint,
        mode: "slack",
        skipConfirmationNotification: false,
        verificationTokenHash: hashVerificationToken(verificationToken),
        verifiedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    if (!inserted.ok) {
      return subscriberLimitFailure(inserted);
    }
    const subscriber = inserted.row;

    await syncComponentSubscriptions({
      subscriberId: subscriber.id,
      statusPageId: statusPage.id as string,
      subscribeToAllComponents: data.subscribeToAllComponents,
      selectedComponentIds: data.selectedComponentIds,
    });

    await syncIncidentSubscriptions({
      subscriberId: subscriber.id,
      statusPageId: statusPage.id as string,
      subscribeToAllIncidents: data.subscribeToAllIncidents,
      selectedIncidentIds: data.selectedIncidentIds,
    });

    // Revalidate the public page
    revalidatePath(`/status/${statusPage.id as string}`);

    const posted = await postSlackVerification(endpoint, statusPage.name as string, verificationToken);
    if (!posted.success) {
      // Drop the unusable row so a corrected retry is not held by the resubmit cooldown.
      await db.delete(statusPageSubscribers).where(eq(statusPageSubscribers.id, subscriber.id));
      return { success: false, message: "Could not post to that Slack webhook. Check the URL and try again." };
    }
    return {
      success: true,
      requiresVerification: true,
      message: "Confirmation link posted to your Slack channel. Open it to start receiving notifications.",
      subscriberId: subscriber.id,
    };
  } catch (error) {
    console.error("Error creating Slack subscription:", safeErrorLabel(error));
    return {
      success: false,
      message: "Failed to create Slack subscription. Please try again later.",
    };
  }
}
