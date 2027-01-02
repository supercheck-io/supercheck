import { hardNavigate } from "@/lib/auth/hard-navigate";
import { takeInviteAccepted } from "@/lib/auth/invite-accepted";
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
    takeInviteAccepted(inviteToken);
    try {
      const acceptResponse = await fetch(`/api/invite/${inviteToken}`, { method: "POST" });
      const acceptResult = await acceptResponse.json();
      if (acceptResponse.ok && acceptResult.success) {
        announceProjectChange();
        // Same landing as every other invite path: the first screen.
        reloadProjectContext(clearProjectsCache, "/setup/welcome");
        return;
      }
    } catch (acceptError) {
      console.error("Error auto-accepting invitation:", acceptError);
    }
    // Fallback: redirect to invite page for manual acceptance
    push(`/invite/${inviteToken}`);
  } else {
    // A full load: this tab may still hold "signed out" from the page that sent the visitor here, and the page guard
    // would act on it and send them back. The OAuth authorize endpoint also answers with a redirect the router can't follow.
    hardNavigate(nextPath ?? "/");
  }
}
