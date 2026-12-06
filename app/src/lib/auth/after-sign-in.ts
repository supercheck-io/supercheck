import { hardNavigate } from "@/lib/auth/hard-navigate";
import { isOAuthResumePath } from "@/lib/auth/safe-next-path";
import { clearProjectsCache } from "@/hooks/use-project-context";
import { announceProjectChange, reloadProjectContext } from "@/lib/project-navigation";

/**
 * Where a browser goes once it holds a session: accept a pending invitation, resume an MCP authorization, or open
 * the allowlisted `next` path. Shared by password sign-in and the two-factor challenge.
 */
export async function continueAfterSignIn({
  inviteToken,
  nextPath,
  push,
}: {
  inviteToken: string | null;
  nextPath: string | null;
  push: (path: string) => void;
}): Promise<void> {
  if (inviteToken) {
    try {
      const acceptResponse = await fetch(`/api/invite/${inviteToken}`, { method: "POST" });
      const acceptResult = await acceptResponse.json();
      if (acceptResponse.ok && acceptResult.success) {
        announceProjectChange();
        // Same landing as every other invite path: the persona question first.
        reloadProjectContext(clearProjectsCache, "/setup/welcome");
        return;
      }
    } catch (acceptError) {
      console.error("Error auto-accepting invitation:", acceptError);
    }
    // Fallback: redirect to invite page for manual acceptance
    push(`/invite/${inviteToken}`);
  } else if (isOAuthResumePath(nextPath)) {
    // The authorize endpoint answers with a redirect, so leave the SPA router.
    hardNavigate(nextPath as string);
  } else {
    push(nextPath ?? "/");
  }
}
