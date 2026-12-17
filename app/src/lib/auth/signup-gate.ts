import { APIError } from "better-auth/api";
import { and, eq, gt, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { invitation } from "@/db/schema";
import { getAllowedEmailDomains, isEmailDomainAllowed, isSignupEnabled } from "@/lib/feature-flags";

/**
 * Registration controls for every path that creates a user (email sign-up, GitHub/Google).
 * SIGNUP_ENABLED=false needs a pending, unexpired invitation for the email; ALLOWED_EMAIL_DOMAINS
 * applies to everyone. Cloud has neither set, so it is unaffected. The error code and message
 * reach the sign-in page through the OAuth callback redirect.
 */
export async function assertNewUserAllowed(
  rawEmail: string | null | undefined,
  // Set for GitHub/Google sign-in: the provider must vouch for the address, as an invitation or domain match proves nothing otherwise.
  oauth?: { emailVerified?: boolean | null },
): Promise<void> {
  const email = rawEmail?.toLowerCase().trim() ?? "";

  if (oauth && oauth.emailVerified !== true && (!isSignupEnabled() || getAllowedEmailDomains().length > 0)) {
    throw new APIError("FORBIDDEN", {
      code: "EMAIL_NOT_VERIFIED",
      message: "Your email address is not verified with this provider. Verify it there and try again.",
    });
  }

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

/** Better Auth `databaseHooks.user.create.before`: picks the OAuth variant by the registered endpoint path. */
export async function assertNewUserAllowedForCreate(
  user: { email?: string | null; emailVerified?: boolean | null },
  ctx?: { path?: string } | null,
): Promise<void> {
  // Super-admin user creation is exempt: the endpoint is permission-gated.
  if (ctx?.path === "/admin/create-user") return;
  // Fail closed: any other endpoint that creates a user (current or future) needs the provider-verified email,
  // except email sign-up and server-side calls with no endpoint context, which have no provider.
  // ctx.path is the registered endpoint, not request input.
  const viaProvider = !!ctx?.path && ctx.path !== "/sign-up/email";
  await assertNewUserAllowed(user.email, viaProvider ? { emailVerified: user.emailVerified } : undefined);
}
