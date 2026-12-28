export const RUNBOOK_URL_MAX = 500;
export const RUNBOOK_URL_ERROR = `Runbook link must be an https:// address of at most ${RUNBOOK_URL_MAX} characters, without a username or password`;
/** Links shown for one incident. */
export const MAX_RUNBOOK_LINKS = 5;

export type RunbookLink = { name: string; url: string };

// Spaces, controls and the characters that break out of chat link syntax are never valid unencoded in a URL.
const HTTPS_URL = /^https:\/\/[^\s<>"\\\p{Cc}\p{Cf}\p{Cs}]+$/iu;

/** The trimmed address, undefined for none (absent, null or empty), null when it is not allowed. */
export function parseRunbookUrl(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return undefined;
  // Measured as sent in chat, where some characters grow and an over-long link loses the whole message.
  if (encodeForChatLink(value).length > RUNBOOK_URL_MAX || !HTTPS_URL.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : value;
  } catch {
    return null;
  }
}

/** For anything that renders or sends a stored value: only an allowed address gets out. */
export const safeRunbookUrl = (raw: unknown): string | undefined => parseRunbookUrl(raw) || undefined;

/** `(`, `)` and `|` would end a Markdown or Slack link early. */
export const encodeForChatLink = (url: string) => url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\|/g, "%7C");

/** The check's name is added only when there is more than one link to tell apart. */
export const runbookLabel = (link: RunbookLink, count: number) => (count > 1 ? `Open runbook: ${link.name.length > 80 ? `${link.name.slice(0, 79)}…` : link.name}` : "Open runbook");
