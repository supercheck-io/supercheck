import { APIError, getSessionFromCtx } from "better-auth/api";
import { avatarVersionOf } from "@/lib/user-avatar-path";
import { isAvatarPreset } from "@/lib/avatar-presets";
import { nameSchema, passwordSchema } from "@/lib/validations/auth";
import type { AuthHookContext } from "./login-lockout-hooks";

function assertValid(schema: typeof nameSchema | typeof passwordSchema, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new APIError("BAD_REQUEST", { message: result.error.issues[0].message });
}

/**
 * Server-side rules for Better Auth endpoints that browsers call directly:
 * no profile edits while impersonating, and `image` may only be cleared, kept, or set
 * to a preset or the user's own uploaded avatar (any other URL would be loaded by every viewer).
 * Names and new passwords follow the same rules as the forms. Signing in never checks the password
 * rule, so accounts with an older password keep working.
 */
export async function guardProfileUpdate(ctx: AuthHookContext) {
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  // Sign-up has no uploaded avatar yet, so an email sign-up may not set one at all.
  if (ctx.path === "/sign-up/email") {
    if (body.image !== undefined && body.image !== null) {
      throw new APIError("BAD_REQUEST", { message: "Upload a photo from your account settings" });
    }
    // A missing or non-text field is left to the endpoint's own check.
    if (typeof body.name === "string") assertValid(nameSchema, body.name);
    if (typeof body.password === "string") assertValid(passwordSchema, body.password);
    return;
  }
  if (ctx.path === "/reset-password" || ctx.path === "/change-password") {
    if (typeof body.newPassword === "string") assertValid(passwordSchema, body.newPassword);
    return;
  }
  if (ctx.path !== "/update-user") return;
  const changesName = body.name !== undefined;
  const changesImage = body.image !== undefined;
  if (!changesName && !changesImage) return;

  const session = await getSessionFromCtx(ctx);
  if (!session) return; // The endpoint itself answers 401.

  if (session.session.impersonatedBy) {
    throw new APIError("FORBIDDEN", { message: "Not allowed while impersonating" });
  }
  // A name from Google or GitHub may not fit the rule; sending it back unchanged is fine.
  if (changesName && !(typeof body.name === "string" && body.name.trim() === session.user.name?.trim())) {
    assertValid(nameSchema, body.name);
  }
  if (changesImage) {
    const image = body.image;
    const allowed =
      image === null ||
      image === session.user.image ||
      isAvatarPreset(image) ||
      (typeof image === "string" && avatarVersionOf(session.user.id, image) !== null);
    if (!allowed) {
      throw new APIError("BAD_REQUEST", { message: "Upload a photo from your account settings" });
    }
  }
}
