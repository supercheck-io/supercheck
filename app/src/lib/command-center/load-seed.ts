import "server-only";
import { unstable_rethrow } from "next/navigation";
import { isAuthError, isProjectConfigError, requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import type { CommandCenterSeed } from "@/hooks/use-command-center";
import { withDeadline } from "@/lib/with-deadline";
import { createLogger } from "@/lib/logger/index";
import { getCommandCenter } from "./load";

const logger = createLogger({ module: "command-center-seed" }) as { error: (data: unknown, message: string) => void };

/** Past this the page stops waiting and the client asks itself. */
const SEED_DEADLINE_MS = 5_000;

/**
 * The home page's data for the signed-in user's current project, read on the server for the page.
 * Same access rule as GET /api/command-center. Resolves to null instead of throwing, so any failure
 * (signed out, no permission, a query error) leaves the page on its normal client request.
 */
export function loadCommandCenterSeed(): Promise<CommandCenterSeed | null> {
  return withDeadline(readSeed(), SEED_DEADLINE_MS, null);
}

// Postgres and Redis report their own login failures with "authentication" in the message: an outage, not a signed-out user.
const BACKEND_AUTH_FAILURE = /password authentication failed|\b\w+ authentication failed for user|NOAUTH|WRONGPASS/i;
/** Postgres SQLSTATE class 28: invalid authorization (password, ident, peer, cert, SCRAM and the rest). */
const POSTGRES_AUTH_CODES = new Set(["28000", "28P01"]);

/** An expired session or a user without a project is normal here: the client request handles it. */
function isSignedOutOrNoProject(error: unknown): boolean {
  const coded = error as { code?: unknown; cause?: { code?: unknown } } | null;
  if ([coded?.code, coded?.cause?.code].some((code) => typeof code === "string" && POSTGRES_AUTH_CODES.has(code))) return false;
  if (error instanceof Error && BACKEND_AUTH_FAILURE.test(error.message)) return false;
  return isAuthError(error) || isProjectConfigError(error);
}

async function readSeed(): Promise<CommandCenterSeed | null> {
  let context: Awaited<ReturnType<typeof requireAuthContext>>;
  try {
    context = await requireAuthContext();
  } catch (error) {
    unstable_rethrow(error);
    if (isSignedOutOrNoProject(error)) return null;
    logSeedFailure(error);
    return null;
  }
  try {
    // The answer also names the person's other projects, as in the route.
    if (context.isCliAuth || !checkPermissionWithContext("project", "view", context)) return null;
    return { userId: context.userId, data: await getCommandCenter(context) };
  } catch (error) {
    unstable_rethrow(error);
    // Past sign-in every failure is a real one, whatever its message says.
    logSeedFailure(error);
    return null;
  }
}

function logSeedFailure(error: unknown) {
  // Name and code only: a failed query's message carries its parameters. Error level makes it a Sentry issue.
  // A wrapped driver error keeps its SQLSTATE on the cause, so that code wins.
  const coded = error as { name?: string; code?: string; cause?: { code?: string } } | null;
  logger.error(
    { errorName: coded?.name ?? "Error", code: coded?.cause?.code ?? coded?.code ?? "" },
    "Command Center seed failed",
  );
}
