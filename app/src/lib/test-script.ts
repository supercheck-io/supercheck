/**
 * Decode, sanitize, and persist Playwright/k6 scripts stored on tests.
 *
 * Scripts are stored as Base64 of UTF-8 source. Older CLI deploys sometimes
 * stored raw TypeScript or compiled JavaScript with an appended binary
 * sourcemap. Execution paths must accept all three and never feed binary
 * blobs to Playwright.
 */

// Scripts can be 1,000,000 characters, so each pattern starts at most once per run of blanks: one that retries at
// every blank takes minutes on a long run and holds up everything else in the process.
const SOURCE_MAP_LINE =
  /^(?<!^[^\S\n\r\u2028\u2029]*[\n\r\u2028\u2029])\s*\/\/[#@]\s*sourceMappingURL=.*$/gm;
const SOURCE_MAP_COMMENT = /\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\//g;

export function sanitizeTestScript(script: string): string {
  let text = script.replace(/\u0000/g, "");

  text = text.replace(SOURCE_MAP_LINE, "");
  const lastCommentEnd = text.lastIndexOf("*/") + 2;
  text = text.slice(0, lastCommentEnd).replace(SOURCE_MAP_COMMENT, "") + text.slice(lastCommentEnd);

  const binaryIndex = text.search(
    /[\uFFFD\u0001-\u0008\u000B\u000C\u000E-\u001F]/,
  );
  if (binaryIndex >= 0) {
    text = text.slice(0, binaryIndex);
  }

  return text.replace(/(?<![ \t])[ \t]+$/gm, "").trimEnd() + (text.length > 0 ? "\n" : "");
}

export function isGenuineBase64(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(trimmed)) {
    return false;
  }

  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    return Buffer.from(decoded, "utf8").toString("base64") === trimmed;
  } catch {
    return false;
  }
}

export function decodeStoredTestScript(script: string | undefined | null): string {
  if (!script) {
    return "";
  }

  const trimmed = script.trim();
  if (isGenuineBase64(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    return sanitizeTestScript(decoded);
  }

  return sanitizeTestScript(script);
}

export function encodeStoredTestScript(script: string): string {
  return Buffer.from(sanitizeTestScript(decodeStoredTestScript(script)), "utf8").toString(
    "base64",
  );
}
