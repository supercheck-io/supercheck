/** The same rule as app/src/lib/runbook-url.ts, applied again before a stored link is sent. */
const HTTPS_URL = /^https:\/\/[^\s<>"\\\x00-\x1f\x7f-\x9f]+$/i; // eslint-disable-line no-control-regex

export function safeRunbookUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (value.length > 500 || !HTTPS_URL.test(value)) return undefined;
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
