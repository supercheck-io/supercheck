export const TEAMS_REJECTED_MESSAGE = "Microsoft Teams did not accept the message: check the webhook URL";

/**
 * Teams answers 200 for a webhook it could not deliver to. The failure is in the body
 * ("Webhook message delivery failed with error: ... HTTP error 410 ...") or, for a webhook that
 * does not exist, the x-proxyerrormessage header. Success is "1" (connector) or 202 with no body (Workflows).
 */
export async function teamsRejection(
  response: { headers?: { get(name: string): string | null }; text?: () => Promise<string> },
): Promise<string | null> {
  if (response.headers?.get("x-proxyerrormessage")) return TEAMS_REJECTED_MESSAGE;
  const body = await response.text?.().catch(() => "");
  return body && /webhook message delivery failed/i.test(body) ? TEAMS_REJECTED_MESSAGE : null;
}
