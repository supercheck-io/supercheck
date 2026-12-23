import { signOut } from "@/utils/auth-client";

/**
 * Starts a fresh sign-in for an action that needs one. A new session opens on the default organization, so it
 * comes back through the organization switch page.
 */
export async function signInAgainForOrganization(organizationId: string) {
  await signOut().catch(() => undefined);
  window.location.replace(new URL(`/sign-in?next=${encodeURIComponent(`/switch-organization?org=${organizationId}`)}`, window.location.origin));
}
