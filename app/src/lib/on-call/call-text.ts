/** What a phone call says, as TwiML. Titles and names are written by customers and by alerts: only words, numbers and plain punctuation of them are spoken, so they can never change the call itself. */
import { safeText } from "@/lib/mcp/redact";

const MAX_TITLE = 120;
const MAX_NAME = 60;

/** One spoken phrase: secrets masked, no markup, no line breaks, no end of a sentence in the middle. */
export function spoken(text: string, max: number): string {
  const words = (safeText(text, 1000) ?? "").normalize("NFKC").replace(/[^\p{L}\p{M}\p{N}.,:%'()/-]+/gu, " ").replace(/[.:]+(?=\s|$)/g, "").trim();
  return [...words].slice(0, max).join("").trim();
}

const xml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const say = (text: string) => `<Say>${xml(text)}</Say>`;
const twice = (text: string) => `${say(text)}<Pause length="1"/>${say(text)}`;
const response = (content: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${content}</Response>`;
const prompt = (incidents: number) => say(`Press 1 to acknowledge${incidents > 1 ? ` all ${incidents}` : ""}, or open the app.`);
/** One key. No key at all ends the call. */
const waitForKey = (callbackUrl: string, content: string) => response(`<Gather input="dtmf" numDigits="1" timeout="10" method="POST" action="${xml(callbackUrl)}">${content}</Gather>`);

export type SpokenIncident = { title: string; severity: string; projectName: string };

/** `incidents`: everything the call is about, most severe first. */
export function pageCall(incidents: SpokenIncident[], callbackUrl: string): string {
  const [first] = incidents;
  const title = spoken(first!.title, MAX_TITLE) || "An incident without a title";
  const project = spoken(first!.projectName, MAX_NAME);
  const about = `everity ${first!.severity.slice(3)}${project ? `, project ${project}` : ""}.`;
  const text = incidents.length > 1
    ? `Supercheck alert: ${incidents.length} incidents need you now. The most severe is ${title}, s${about}`
    : `Supercheck alert: ${title}. S${about}`;
  return waitForKey(callbackUrl, `${twice(text)}${prompt(incidents.length)}`);
}

export const askAgain = (callbackUrl: string, incidents: number) => waitForKey(callbackUrl, prompt(incidents));
export const sayAndEnd = (text: string) => response(say(text));
export const testCall = () => response(twice("This is a test call from Supercheck. We call you like this when you are on call and do not answer a page. There is nothing to do."));
/** Never says the key: only who sees the screen knows it. */
export const confirmCall = (callbackUrl: string) => waitForKey(callbackUrl, twice("This is Supercheck. To get calls on this number when you are on call, press the key shown on your screen. If you did not ask for this call, hang up."));
/** For the provider when there is nothing more to say. */
export const nothing = () => response("");
