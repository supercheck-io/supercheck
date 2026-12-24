"use server";

import { db } from "@/utils/db";
import { statusPageSubscribers } from "@/db/schema";
import { eq } from "drizzle-orm";
import { isUnsubscribeTokenShape, unsubscribeTokenCondition } from "@/lib/subscriber-tokens";
import { revalidatePath } from "next/cache";
import { UNSUBSCRIBE_WINDOW_SECONDS, withinUnsubscribeLimit } from "@/lib/unsubscribe-rate-limit";
import { publicStatusPageName } from "@/lib/status-pages/public-name";

const RATE_LIMITED = {
  success: false,
  rateLimited: true,
  retryAfter: UNSUBSCRIBE_WINDOW_SECONDS,
  message: "Too many requests. Please try again in a few minutes.",
} as const;

export async function unsubscribeFromStatusPage(token: string) {
  try {
    if (!(await withinUnsubscribeLimit("status-unsubscribe"))) return RATE_LIMITED;
    const where = isUnsubscribeTokenShape(token) ? unsubscribeTokenCondition(token) : null;
    if (!where) {
      return {
        success: false,
        message: "Invalid unsubscribe token",
      };
    }

    // Find subscriber with this unsubscribe token
    const subscriber = await db.query.statusPageSubscribers.findFirst({
      where,
    });

    if (!subscriber) {
      return {
        success: false,
        message: "Invalid unsubscribe link",
      };
    }

    // Check if already unsubscribed (purge date set)
    if (subscriber.purgeAt) {
      return {
        success: true,
        alreadyUnsubscribed: true,
        message: "You have already unsubscribed",
        statusPageId: subscriber.statusPageId,
      };
    }

    // Set purge date to 30 days from now (soft delete)
    const purgeDate = new Date();
    purgeDate.setDate(purgeDate.getDate() + 30);

    await db
      .update(statusPageSubscribers)
      .set({
        purgeAt: purgeDate,
        webhookVerificationTokenHash: null,
        webhookVerificationExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(eq(statusPageSubscribers.id, subscriber.id));

    // Revalidate both public and internal paths
    revalidatePath(`/status/${subscriber.statusPageId}`);
    revalidatePath(`/status-pages/${subscriber.statusPageId}/public`);

    return {
      success: true,
      message: "You have been successfully unsubscribed",
      statusPageId: subscriber.statusPageId,
      email: subscriber.email,
    };
  } catch (error) {
    console.error("Error unsubscribing:", error);
    return {
      success: false,
      message: "An error occurred while unsubscribing. Please try again.",
    };
  }
}

export async function getSubscriberByToken(token: string) {
  try {
    if (!(await withinUnsubscribeLimit("status-unsubscribe"))) {
      return { success: false, subscriber: null, rateLimited: true, retryAfter: UNSUBSCRIBE_WINDOW_SECONDS };
    }
    const where = unsubscribeTokenCondition(token);
    if (!where) {
      return { success: false, subscriber: null };
    }

    const subscriber = await db.query.statusPageSubscribers.findFirst({
      where,
      // SECURITY: explicit allow-list; never return tokens or webhook secrets.
      columns: {
        id: true,
        email: true,
        statusPageId: true,
        purgeAt: true,
      },
      with: {
        statusPage: { columns: { name: true, headline: true, language: true } },
      },
    });

    if (!subscriber) {
      return { success: false, subscriber: null };
    }

    const { statusPage, ...rest } = subscriber;
    return {
      success: true,
      subscriber: {
        ...rest,
        statusPage: statusPage && { name: publicStatusPageName(statusPage), language: statusPage.language },
      },
    };
  } catch (error) {
    console.error("Error fetching subscriber:", error);
    return { success: false, subscriber: null };
  }
}
