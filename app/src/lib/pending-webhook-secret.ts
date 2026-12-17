import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/utils/db";
import { statusPageSubscribers } from "@/db/schema";
import { encryptWebhookSecret, resolveWebhookSecret } from "@/lib/subscriber-tokens";
import { generateWebhookSecret } from "@/lib/webhook-utils";

type PendingRow = { id: string; webhookSecretEncrypted: string | null };

/**
 * Secret for a challenge to a pending webhook subscription. The stored one is reused, so a retried challenge
 * hands the endpoint the secret it may already hold. When none can be read, a new one is saved on the row
 * BEFORE it is sent (without activating anything): if the endpoint keeps it but the response is lost, the next
 * retry carries the same secret instead of minting an unsigned replacement the receiver would reject.
 */
export async function ensurePendingWebhookSecret(subscriber: PendingRow): Promise<string> {
  try {
    const stored = resolveWebhookSecret(subscriber);
    if (stored) return stored;
  } catch {
    // Unreadable ciphertext (key change): replace it. Log the subscriber only, never secret material.
    console.warn(`Stored webhook secret unreadable for subscriber ${subscriber.id}; issuing a new one`);
  }
  const candidate = generateWebhookSecret();
  const column = statusPageSubscribers.webhookSecretEncrypted;
  // Compare-and-set on the value we read, so two concurrent retries cannot each save and send a different secret.
  const saved = await db
    .update(statusPageSubscribers)
    .set({ webhookSecretEncrypted: encryptWebhookSecret(candidate) })
    .where(and(
      eq(statusPageSubscribers.id, subscriber.id),
      isNull(statusPageSubscribers.verifiedAt),
      isNull(statusPageSubscribers.purgeAt),
      isNull(statusPageSubscribers.quarantinedAt),
      subscriber.webhookSecretEncrypted === null ? isNull(column) : eq(column, subscriber.webhookSecretEncrypted),
    ))
    .returning({ id: statusPageSubscribers.id });
  if (saved.length) return candidate;
  const current = await db.query.statusPageSubscribers.findFirst({
    where: eq(statusPageSubscribers.id, subscriber.id),
    columns: { webhookSecretEncrypted: true },
  });
  const winner = current ? resolveWebhookSecret(current) : null;
  if (!winner) throw new Error("Could not save the pending webhook secret");
  return winner;
}
