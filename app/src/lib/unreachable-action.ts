/**
 * For `.catch()` on a server action: the call itself rejects when the browser is offline or the app was updated
 * after the page opened, and an unhandled rejection shows the user nothing.
 */
export function unreachable() {
  return { success: false as const, message: "Could not reach the server. Try again, or reload the page." };
}
