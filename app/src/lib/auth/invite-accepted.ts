/**
 * Remembers, in this tab only, that Accept was pressed before signing in, so the person is not asked twice.
 * Only that click may write it: opening an invitation link must never join by itself.
 */
const KEY = "invite-accepted";

export function rememberInviteAccepted(token: string) {
  try {
    sessionStorage.setItem(KEY, token);
  } catch {
    // Storage is blocked: the page asks again.
  }
}

/** True once, and only for the invitation that was accepted. */
export function takeInviteAccepted(token: string): boolean {
  try {
    const accepted = sessionStorage.getItem(KEY) === token;
    sessionStorage.removeItem(KEY);
    return accepted;
  } catch {
    return false;
  }
}
