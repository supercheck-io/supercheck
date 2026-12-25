import type { BetterAuthOptions } from "better-auth";
import { safeErrorFields } from "@/lib/log-safe-error";
import { scrubString } from "@/lib/sentry-scrub";

/** Better Auth logs a failed query as it is, and the parameter of a session query is the live session token. */
export const authLogger: NonNullable<BetterAuthOptions["logger"]> = {
  log: (level, message, ...args) =>
    console[level](
      `[Better Auth] ${scrubString(String(message))}`,
      ...args.map((arg) => (arg instanceof Error ? safeErrorFields(arg) : typeof arg === "string" ? scrubString(arg) : arg)),
    ),
};
