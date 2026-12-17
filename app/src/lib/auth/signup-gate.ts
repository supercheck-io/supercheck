import { APIError } from "better-auth/api";
import { and, eq, gt, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { invitation } from "@/db/schema";
import { isEmailDomainAllowed, isSignupEnabled } from "@/lib/feature-flags";

/**
 * Registration controls for every path that creates a user (email sign-up, GitHub/Google).
 * SIGNUP_ENABLED=false needs a pending, unexpired invitation for the email; ALLOWED_EMAIL_DOMAINS
 * applies to everyone. Cloud has neither set, so it is unaffected. The error code and message
 * reach the sign-in page through the OAuth callback redirect.
 */
export async function assertNewUserAllowed(rawEmail: string | null | undefined): Promise<void> {
  const email = rawEmail?.toLowerCase().trim() ?? "";

  if (!isSignupEnabled()) {
    const [invite] = email
      ? await db
          .select({ id: invitation.id })
          .from(invitation)
          .where(
            and(
              sql`LOWER(${invitation.email}) = ${email}`,
              eq(invitation.status, "pending"),
              gt(invitation.expiresAt, new Date()),
            ),
          )
          .limit(1)
      : [];
    if (!invite) {
      throw new APIError("FORBIDDEN", {
        code: "SIGNUP_DISABLED",
        message: "New account registration is currently disabled. Please contact your administrator.",
      });
    }
  }

  if (!isEmailDomainAllowed(email)) {
    throw new APIError("FORBIDDEN", {
      code: "EMAIL_DOMAIN_NOT_ALLOWED",
      message: "Registration is restricted to specific email domains. Please use an allowed email address.",
    });
  }
}
