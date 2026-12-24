"use server";

import { sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { verifyEmailOptOutToken } from "@/lib/subscriber-tokens";
import { UNSUBSCRIBE_WINDOW_SECONDS, withinUnsubscribeLimit } from "@/lib/unsubscribe-rate-limit";

/** Turns off setup reminders and tips. An authentic link answers the same whether or not the account still exists. */
export async function unsubscribeFromNudges(token: string) {
  try {
    if (!(await withinUnsubscribeLimit("email-opt-out"))) return { success: false, rateLimited: true, retryAfter: UNSUBSCRIBE_WINDOW_SECONDS };
    const userId = verifyEmailOptOutToken(token);
    if (!userId) return { success: false };
    // INSERT ... SELECT: a deleted account is a no-op, not a foreign key error.
    await db.execute(sql`INSERT INTO email_opt_outs (user_id) SELECT id FROM "user" WHERE id = ${userId} ON CONFLICT DO NOTHING`);
    return { success: true };
  } catch (error) {
    console.error("Error turning off setup emails:", error);
    return { success: false, unavailable: true };
  }
}
