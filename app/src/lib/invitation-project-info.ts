/** The project ids an invitation was made for. Older invitations hold the list as JSON text. */
export function invitedProjectIds(selectedProjects: unknown): string[] {
  let ids = selectedProjects;
  if (typeof ids === "string") {
    try {
      ids = JSON.parse(ids);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.filter((id): id is string => typeof id === "string").map((id) => id.trim()).filter(Boolean))];
}

/**
 * The invitations the Members page lists, from a list ordered newest first. A declined one shows only
 * until its address is invited again or joins.
 */
export function listedInvitations<T extends { email: string; status: string }>(invitations: T[], memberEmails: string[]): T[] {
  const settled = new Set(memberEmails.map((email) => email.toLowerCase()));
  return invitations.filter((invite) => {
    const email = invite.email.toLowerCase();
    const replaced = settled.has(email);
    settled.add(email);
    return invite.status === "pending" || invite.status === "expired" || (invite.status === "rejected" && !replaced);
  });
}

/** 'expired' is never stored; derive it from expiresAt. (Re-inviting an address marks its stale pending invitation 'cancelled'.) */
export function withEffectiveStatus<T extends { status: string; expiresAt: Date }>(invite: T): T {
  return invite.status === "pending" && invite.expiresAt.getTime() < Date.now() ? { ...invite, status: "expired" } : invite;
}
