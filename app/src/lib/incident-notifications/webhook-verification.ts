import { and, count, eq, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import { db } from "@/utils/db";
import { safeErrorFields } from "@/lib/log-safe-error";
import { statusPageSubscribers, statusPages } from "@/db/schema";
import { checkSubscriberLimit } from "@/lib/middleware/plan-enforcement";
import { insertWithinPlanLimit, type PlanLimitTransaction } from "@/lib/middleware/plan-limit-lock";
import {
  generateWebhookVerificationToken,
  hashWebhookVerificationToken,
} from "@/lib/webhook-utils";
import { encryptWebhookSecret } from "@/lib/subscriber-tokens";
import { sendWebhookVerificationChallenge } from "@/lib/webhook-delivery.service";

const WEBHOOK_ROTATION_COOLDOWN_MS = 60 * 1000;
const WEBHOOK_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

/** Coarse, non-leaky failure category for authenticated owners; never echoes addresses or resolver text. */
export function describeUnreachable(message: string): string {
  if (/timeout|timed out|aborted/i.test(message)) return "Endpoint timed out";
  // Unknown names and names that resolve to blocked ranges share one text, so it cannot probe internal DNS.
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|dns|resolve|private|reserved|not allowed|blocked/i.test(message)) {
    return "Host could not be resolved to an allowed public address";
  }
  if (/ECONNREFUSED|refused/i.test(message)) return "Connection refused";
  return "Could not reach the endpoint";
}

/**
 * Send a fresh ownership challenge. The row stays unverified until the
 * endpoint echoes the token, and unverified rows are filtered out of every
 * notification recipient query.
 */
export async function sendWebhookChallenge(params: {
  subscriberId: string;
  endpoint: string;
  statusPageId: string;
  /** Only for authenticated owners: report a failure category instead of the generic message. */
  revealReason?: boolean;
  /**
   * Re-subscribing a quarantined or unsubscribed row: leave its verification, quarantine and purge state
   * untouched until the endpoint proves ownership, then clear them in the activation step.
   */
  resume?: boolean;
  /** Resume mode: the row version the caller claimed; if a removal changed the row since, the challenge is not started. */
  expectedUpdatedAt?: Date;
  /**
   * Resume mode only: runs in the same transaction as the activation update, so a failure leaves the row
   * exactly as it was. Used to save the new subscription scope together with the activation.
   */
  onActivate?: (executor: PlanLimitTransaction) => Promise<void>;
  /**
   * New signing secret. It is sent only inside the challenge request, so only the endpoint receives it, and the
   * encrypted copy is stored in the activation write: the row never becomes verified with a secret anyone else saw.
   */
  webhookSecret?: string;
  /**
   * Re-key a verified, active endpoint. The row stays verified and keeps delivering throughout, so a delivery
   * that bumps updatedAt cannot race the activation, and no plan-limit check runs (the subscriber count is unchanged).
   * The activation matches the challenge token only, so a secret the endpoint received is always the one stored.
   */
  rotate?: boolean;
  /** Rotation only: the endpoint's current secret, used to sign the challenge that carries the new one. */
  currentSecret?: string;
  /** Refuse (without sending) when the row was challenged or changed within this window, so repeated clicks cannot flood the endpoint. */
  cooldownMs?: number;
}): Promise<{ verified: boolean; error?: string }> {
  const token = generateWebhookVerificationToken();
  const now = new Date();
  const tokenHash = hashWebhookVerificationToken(token);
  const [pending] = await db
    .update(statusPageSubscribers)
    .set({
      webhookVerificationTokenHash: tokenHash,
      webhookVerificationExpiresAt: new Date(
        now.getTime() + (params.rotate ? WEBHOOK_ROTATION_COOLDOWN_MS : WEBHOOK_VERIFICATION_TTL_MS),
      ),
      ...(params.resume || params.rotate ? {} : { verifiedAt: null }),
      // A rotation leaves the version marker alone: deliveries bump it and must not invalidate the challenge.
      ...(params.rotate ? {} : { updatedAt: now }),
    })
    .where(and(
      eq(statusPageSubscribers.id, params.subscriberId),
      eq(statusPageSubscribers.statusPageId, params.statusPageId),
      eq(statusPageSubscribers.endpoint, params.endpoint),
      eq(statusPageSubscribers.mode, "webhook"),
      ...(params.rotate
        ? [
            isNull(statusPageSubscribers.purgeAt),
            isNotNull(statusPageSubscribers.verifiedAt),
            isNull(statusPageSubscribers.quarantinedAt),
            // The expiry doubles as cooldown and single-flight guard: a rotation attempt, failed or not, keeps the
            // row closed to the next one for a minute, so repeated clicks cannot flood the endpoint.
            or(
              isNull(statusPageSubscribers.webhookVerificationExpiresAt),
              lt(statusPageSubscribers.webhookVerificationExpiresAt, now),
            ),
          ]
        : params.resume
        ? (params.expectedUpdatedAt ? [eq(statusPageSubscribers.updatedAt, params.expectedUpdatedAt)] : [])
        : [isNull(statusPageSubscribers.purgeAt), isNull(statusPageSubscribers.verifiedAt)]),
      ...(params.cooldownMs
        ? [or(
            isNull(statusPageSubscribers.updatedAt),
            lt(statusPageSubscribers.updatedAt, new Date(now.getTime() - params.cooldownMs)),
          )]
        : []),
    ))
    .returning({ id: statusPageSubscribers.id });
  if (!pending) {
    return {
      verified: false,
      error: params.cooldownMs
        ? "A challenge was sent recently or the subscriber changed. Please wait a minute and try again."
        : params.rotate
          ? "A rotation is already in progress or the endpoint is no longer active. Please try again shortly."
          : "Subscriber is no longer pending verification.",
    };
  }

  // A failed resume must not leave a live challenge on a row that stays quarantined or unsubscribed.
  const abandon = async () => {
    if (!params.resume && !params.rotate) return;
    await db.update(statusPageSubscribers)
      .set(params.rotate
        ? { webhookVerificationTokenHash: null }
        : { webhookVerificationTokenHash: null, webhookVerificationExpiresAt: null })
      .where(and(
        eq(statusPageSubscribers.id, params.subscriberId),
        eq(statusPageSubscribers.webhookVerificationTokenHash, tokenHash),
      ));
  };

  // Every exit but a successful activation (failed echo, throw, missing page) abandons the pending challenge.
  let succeeded = false;
  try {
    // Encrypt first: a key failure aborts before the secret leaves the server.
    const encryptedSecret = params.webhookSecret ? encryptWebhookSecret(params.webhookSecret) : null;
    const result = await sendWebhookVerificationChallenge(params.endpoint, {
      type: "supercheck.webhook.verification",
      token,
      statusPageId: params.statusPageId,
      createdAt: now.toISOString(),
      ...(params.webhookSecret ? { signingSecret: params.webhookSecret } : {}),
    }, params.rotate ? params.currentSecret : undefined);
    if (!result.success) {
      // Anonymous subscribers see this text, so network/DNS/SSRF-policy detail stays in the server log.
      if (result.statusCode === undefined) {
        console.warn("Webhook verification challenge failed:", result.error);
        return {
          verified: false,
          error: params.revealReason ? describeUnreachable(result.error ?? "") : "Could not reach the endpoint",
        };
      }
      return { verified: false, error: result.error };
    }

    const page = await db.query.statusPages.findFirst({
      where: eq(statusPages.id, params.statusPageId),
      columns: { organizationId: true },
    });
    if (!page) return { verified: false, error: "Status page no longer exists." };

    const activateOn = async (executor: Pick<typeof db, "update">) => {
      const rows = await executor
        .update(statusPageSubscribers)
        .set({
          ...(params.rotate ? {} : { verifiedAt: new Date(), webhookVerificationExpiresAt: null }),
          webhookVerificationTokenHash: null,
          ...(params.rotate ? {} : { webhookFailures: 0 }),
          ...(params.resume ? { purgeAt: null, quarantinedAt: null } : {}),
          ...(encryptedSecret ? { webhookSecretEncrypted: encryptedSecret } : {}),
          updatedAt: new Date(),
        })
        .where(and(
          eq(statusPageSubscribers.id, params.subscriberId),
          eq(statusPageSubscribers.webhookVerificationTokenHash, tokenHash),
          // Resume clears purge and quarantine, so any write since the challenge began (unsubscribe, removal,
          // retirement) bumps updatedAt and must win over the echo.
          ...(params.rotate
            ? [isNull(statusPageSubscribers.purgeAt)]
            : params.resume
            ? [eq(statusPageSubscribers.updatedAt, now)]
            : [isNull(statusPageSubscribers.purgeAt), isNull(statusPageSubscribers.verifiedAt)]),
        ))
        .returning({ id: statusPageSubscribers.id });
      if (rows.length && params.resume && params.onActivate) await params.onActivate(executor as PlanLimitTransaction);
      return rows;
    };
    // With a scope callback the activation must be one transaction, also when no plan lock supplies one.
    const activate = (executor: PlanLimitTransaction | typeof db) =>
      params.onActivate && params.resume && executor === db
        ? db.transaction((tx) => activateOn(tx))
        : activateOn(executor);

    // Ownership checks perform network I/O outside the plan lock. Only the
    // current challenge may activate, and activation shares email/Slack limits.
    const activated = page.organizationId && !params.rotate
      ? await insertWithinPlanLimit({
          organizationId: page.organizationId,
          resource: "subscribers",
          lockKey: params.statusPageId,
          check: checkSubscriberLimit,
          countRows: async (tx) => {
            const [row] = await tx.select({ value: count() })
              .from(statusPageSubscribers)
              .where(and(
                eq(statusPageSubscribers.statusPageId, params.statusPageId),
                ne(statusPageSubscribers.id, params.subscriberId),
                isNull(statusPageSubscribers.purgeAt),
                isNotNull(statusPageSubscribers.verifiedAt),
              ));
            return row?.value ?? 0;
          },
          insert: activate,
        })
      : { ok: true as const, row: await activate(db) };
    if (!activated.ok) return {
      verified: false,
      error: activated.busy
        ? "Too many concurrent requests. Please retry shortly."
        : activated.check.error || "Subscriber limit reached for this status page.",
    };
    if (!activated.row.length) return {
      verified: false,
      error: "Verification was superseded or the subscriber is no longer active. Please retry.",
    };
    succeeded = true;
    return { verified: true };
  } finally {
    if (!succeeded) await abandon().catch((error) => console.warn("Could not clear pending webhook challenge:", safeErrorFields(error)));
  }
}
