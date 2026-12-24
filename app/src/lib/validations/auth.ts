import { z } from "zod";

/**
 * Email validation schema for signup (invitation flow only)
 * No disposable email blocking since social-only signup prevents throwaway emails.
 * New users must sign up with GitHub or Google OAuth.
 */
export const signupEmailSchema = z
  .string()
  .trim()
  .min(1, "Email is required")
  .email("Please enter a valid email address")
  .max(255, "Email must be 255 characters or less");

/**
 * Email validation schema for login (without disposable check)
 * We don't block disposable emails on login as they may have existing accounts
 */
export const loginEmailSchema = z
  .string()
  .min(1, "Email is required")
  .email("Please enter a valid email address")
  .max(255, "Email must be 255 characters or less");

/**
 * Password validation schema with strong requirements
 */
export const passwordSchema = z
  .string()
  .min(1, "Password is required")
  .min(8, "Password must be at least 8 characters")
  .max(128, "Password must be 128 characters or less")
  .regex(
    /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
    "Password must contain at least one uppercase letter, one lowercase letter, and one number"
  );

/**
 * A person's name in any language. The verification email greets the person by it, at an address nobody has
 * confirmed yet, so nothing that a mail app would turn into a link is accepted. The length is checked before
 * trimming, because the server stores the name as it was sent.
 */
export const nameSchema = z
  .string()
  .max(100, "Name must be 100 characters or less")
  .trim()
  .min(1, "Name is required")
  .min(2, "Name must be at least 2 characters")
  .regex(
    // With the joiners of Persian and Indic names (U+200C, U+200D) and the Catalan middle dot.
    /^(?=.*\p{L})[\p{L}\p{M}\p{N}\p{Zs}\u200C\u200D\-'’.,()·]+$/u,
    "Name can only contain letters, numbers, spaces, hyphens, apostrophes, periods, commas and parentheses"
  )
  .regex(/^(?!.*\.[\p{L}\p{M}\p{N}\u200C\u200D]{2})/u, "Put a space after the period in your name");

/**
 * Login form schema
 */
export const loginFormSchema = z.object({
  email: loginEmailSchema,
  password: z.string().min(1, "Password is required"),
});

/**
 * Signup form schema with all validations
 */
export const signupFormSchema = z.object({
  name: nameSchema,
  email: signupEmailSchema,
  password: passwordSchema,
});

export type LoginFormData = z.infer<typeof loginFormSchema>;
export type SignupFormData = z.infer<typeof signupFormSchema>;

/**
 * Invitation ids are UUIDs. Anything else in the `?invite=` query param is
 * treated as absent so it can never be interpolated into an API path or
 * redirect (e.g. `..%2F..%2Fapi%2Fx`).
 */
const INVITE_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseInviteToken(value: string | null): string | null {
  return value && INVITE_TOKEN_PATTERN.test(value) ? value : null;
}
