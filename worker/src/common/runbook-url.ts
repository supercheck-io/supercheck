/** The same rule as app/src/lib/runbook-url.ts, applied again before a stored link is sent. */
const HTTPS_URL = /^https:\/\/[^\s<>"\\\p{Cc}\p{Cf}\p{Cs}]+$/iu;

export function safeRunbookUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (encodeForChatLink(value).length > 500 || !HTTPS_URL.test(value))
    return undefined;
  try {
    const url = new URL(value);
    return url.username || url.password ? undefined : value;
  } catch {
    return undefined;
  }
}

/** `(`, `)` and `|` would end a Markdown or Slack link early. */
export const encodeForChatLink = (url: string) =>
  url.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\|/g, '%7C');
