/**
 * Decode and sanitize Playwright/k6 scripts stored on tests.
 *
 * Scripts are stored as Base64 of UTF-8 source. Older CLI deploys sometimes
 * stored raw TypeScript or compiled JavaScript with an appended binary
 * sourcemap. Monitor execution used to Base64-decode blindly, which corrupted
 * raw TypeScript and left binary sourcemap bytes in compiled output.
 */

// Scripts can be 1,000,000 characters, so each pattern starts at most once per run of blanks: one that retries at
// every blank takes minutes on a long run and holds up everything else in the process.
const SOURCE_MAP_LINE =
  /^(?<!^[^\S\n\r\u2028\u2029]*[\n\r\u2028\u2029])\s*\/\/[#@]\s*sourceMappingURL=.*$/gm;
const SOURCE_MAP_COMMENT = /\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\//g;

export function sanitizeTestScript(script: string): string {
  let text = script.split('\0').join('');

  text = text.replace(SOURCE_MAP_LINE, '');
  const lastCommentEnd = text.lastIndexOf('*/') + 2;
  text =
    text.slice(0, lastCommentEnd).replace(SOURCE_MAP_COMMENT, '') +
    text.slice(lastCommentEnd);

  const binaryIndex = findBinaryControlCharacter(text);
  if (binaryIndex >= 0) {
    text = text.slice(0, binaryIndex);
  }

  return (
    text.replace(/(?<![ \t])[ \t]+$/gm, '').trimEnd() +
    (text.length > 0 ? '\n' : '')
  );
}

function findBinaryControlCharacter(value: string): number {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code === 0xfffd ||
      (code >= 1 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31)
    ) {
      return index;
    }
  }

  return -1;
}

export function isGenuineBase64(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(trimmed)) {
    return false;
  }

  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    return Buffer.from(decoded, 'utf8').toString('base64') === trimmed;
  } catch {
    return false;
  }
}

export function decodeStoredTestScript(
  script: string | undefined | null,
): string {
  if (!script) {
    return '';
  }

  const trimmed = script.trim();
  if (isGenuineBase64(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    return sanitizeTestScript(decoded);
  }

  return sanitizeTestScript(script);
}
