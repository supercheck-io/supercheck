/**
 * Remembers, in this tab only, that Accept was pressed before signing in, so the person is not asked twice.
 * Only that click may write it: opening an invitation link must never join by itself.
 */
const KEY = "invite-accepted";
/** Long enough for a sign-in with a second factor; after that the page asks again. */
const VALID_MS = 15 * 60_000;

export function rememberInviteAccepted(token: string) {
  try {
    sessionStorage.setItem(KEY, `${token} ${Date.now()}`);
  } catch {
    // Storage is blocked: the page asks again.
  }
}

/** True once, and only for the invitation that was accepted. Every automatic join calls it, so a refused one is not sent twice. */
export function takeInviteAccepted(token: string): boolean {
  try {
    const [accepted, at] = (sessionStorage.getItem(KEY) ?? "").split(" ");
    sessionStorage.removeItem(KEY);
    const age = Date.now() - Number(at);
    return accepted === token && age >= 0 && age < VALID_MS;
  } catch {
    return false;
  }
}
