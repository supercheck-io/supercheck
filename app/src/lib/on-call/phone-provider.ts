/** The one place that talks to the phone provider (Twilio's REST API). Nothing here logs or throws a number, a token or a request: errors carry the provider's error code only. */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Well under the engine's claim. */
const START_TIMEOUT_MS = 15_000;
/** Voicemail often picks up after about 25 seconds, and ringing longer than this wakes nobody. */
const RING_SECONDS = 30;
/** The text twice, the prompt and a few wrong keys fit well inside. */
const MAX_CALL_SECONDS = 90;
export const LONGEST_CALL_SECONDS = RING_SECONDS + MAX_CALL_SECONDS;
/** The request never left, so no phone rings. After anything else one might. */
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

function account() {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, TWILIO_FROM_NUMBER: from } = process.env;
  return sid && token && from ? { sid, token, from } : null;
}

/** Whether this installation can make phone calls. Without it nothing about calls is shown or done. */
export const callsConfigured = () => account() !== null;

export class CallNotStarted extends Error {
  /** `mayRing`: no answer came back, so the call may have started all the same. */
  constructor(code: string, readonly mayRing: boolean) {
    super(`The phone provider did not start the call (${code})`);
    this.name = "CallNotStarted";
  }
}

/** Starts a call that plays `twiml` and reports its end to `callbackUrl`. Returns the provider's id of the call. */
export async function startCall({ to, twiml, callbackUrl }: { to: string; twiml: string; callbackUrl: string }): Promise<string> {
  const provider = account();
  if (!provider) throw new CallNotStarted("not set up", false);
  let response: Response;
  try {
    response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(provider.sid)}/Calls.json`, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Basic ${Buffer.from(`${provider.sid}:${provider.token}`).toString("base64")}` },
      body: new URLSearchParams({ To: to, From: provider.from, Twiml: twiml, StatusCallback: callbackUrl, Timeout: String(RING_SECONDS), TimeLimit: String(MAX_CALL_SECONDS) }),
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    });
  } catch (error) {
    // Not passed on as the cause: it can quote the request.
    const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    throw new CallNotStarted(typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? code : "no answer", !(typeof code === "string" && NOT_SENT.has(code)));
  }
  const body = (await response.json().catch(() => null)) as { sid?: unknown; code?: unknown } | null;
  if (!response.ok) throw new CallNotStarted(typeof body?.code === "number" ? String(body.code) : `HTTP ${response.status}`, false);
  if (typeof body?.sid !== "string" || !/^CA[0-9a-fA-F]{32}$/.test(body.sid)) throw new CallNotStarted("unexpected answer", true);
  return body.sid;
}

/** Whether the provider sent this form to exactly this address. */
export function signedByProvider(url: string, params: URLSearchParams, signature: string | null): boolean {
  const provider = account();
  if (!provider || !signature) return false;
  const data = [...new Set(params.keys())].sort().map((name) => [...new Set(params.getAll(name))].sort().map((value) => name + value).join("")).join("");
  const expected = createHmac("sha1", provider.token).update(url + data).digest();
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
