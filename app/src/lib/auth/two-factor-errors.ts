/** Maps the plugin's error codes to what the person should do next. `restart` means the challenge is spent. */
export function challengeError(code: string | undefined, backup: boolean, status?: number): { message: string; restart?: boolean } {
  // The request limiter answers before the code is checked: it was not a wrong code.
  if (status === 429 && code !== "ACCOUNT_TEMPORARILY_LOCKED") return { message: "Too many attempts. Wait a few seconds and try again." };
  switch (code) {
    case "INVALID_TWO_FACTOR_COOKIE":
      return { message: "This sign-in timed out. Sign in again to get a new code prompt.", restart: true };
    case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
      return { message: "Too many wrong codes. Sign in again to continue.", restart: true };
    case "ACCOUNT_TEMPORARILY_LOCKED":
      return { message: "Too many wrong codes. Two-factor sign-in is locked for 15 minutes; try again after that." };
    default:
      return {
        message: backup
          ? "That backup code didn't work. Check it, or use one you haven't used before."
          : "That code didn't work. Enter the current code from your authenticator app.",
      };
  }
}
