"use server";

import { safeErrorFields } from "@/lib/log-safe-error";
import { saveSetupEmailChoice } from "@/lib/setup/setup-email-choice";
import { verifyEmailOptOutToken } from "@/lib/subscriber-tokens";
import { UNSUBSCRIBE_WINDOW_SECONDS, withinUnsubscribeLimit } from "@/lib/unsubscribe-rate-limit";

/** Turns off setup reminders and tips. An authentic link answers the same whether or not the account still exists. */
export async function unsubscribeFromNudges(token: string) {
  try {
    if (!(await withinUnsubscribeLimit("email-opt-out"))) return { success: false, rateLimited: true, retryAfter: UNSUBSCRIBE_WINDOW_SECONDS };
    const userId = verifyEmailOptOutToken(token);
    if (!userId) return { success: false };
    await saveSetupEmailChoice(userId, false);
    return { success: true };
  } catch (error) {
    console.error("Error turning off setup emails:", safeErrorFields(error));
    return { success: false, unavailable: true };
  }
}
