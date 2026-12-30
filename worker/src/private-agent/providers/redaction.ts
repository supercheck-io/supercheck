// Shared by the app and the Private Agent worker, see provider-core.ts.
// Rules start with (?:\b|(?<=\\[nrt])): in JSON text the letter of an escaped line break hides the word boundary.
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // The password may contain "/" or "@": greedy to the last "@" before whitespace (bounded, so still linear); a port (then / ? # , or space) is not a password; an IPv6 bracket host is not a user.
  // scheme://user:password@host keeps scheme, user and host; must run before the email pattern, which needs a dotted host.
  [
    /(?:\b|(?<=\\[nrt]))([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@[]{0,200}:)(?!\d{1,5}(?:[/?#,\s]|$))[^\s]{1,500}(@)/gi,
    '$1[REDACTED]$2',
  ],
  // scheme://<token>@host: the whole user part is a credential (ghp_, glpat-, sk-, xox*, or a long opaque string).
  [
    /(?:\b|(?<=\\[nrt]))([a-z][a-z0-9+.-]{0,30}:\/\/)(?:(?:(?:ghp|gho|ghu|ghs|ghr)_|glpat-|sk-|xox[a-z]-)[A-Za-z0-9_-]+|[A-Za-z0-9_-]{21,200})(@)/gi,
    '$1[REDACTED]$2',
  ],
  // Provider payloads commonly serialize secrets as quoted JSON fields.
  // Field names ending in a secret word, any case or prefix ("clientSecret", "db_password"), so "tokenizer" or
  // "token_count" stay readable; bounded so the scan stays linear.
  [
    /("[A-Za-z0-9_-]{0,40}(?:token|(?:api|access|private|secret|signing|encryption|master|account|license)[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)"\s*:\s*)"(?:\\.|[^"\\])*(?:"|\\?$)/gi,
    '$1"[REDACTED]"',
  ],
  // The same field inside a quoted JSON string, at any depth: the quotes that end the value have as many backslashes as those that open it, after any escaped backslashes that end the value. Line breaks between fields are escaped too, with fewer backslashes than the quotes. A cut-off value runs to the end of the line.
  [
    /((?<!\\)(\\{1,15})"[A-Za-z0-9_-]{0,40}(?:token|(?:api|access|private|secret|signing|encryption|master|account|license)[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*\2")[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)/gi,
    '$1[REDACTED]$2"',
  ],
  // Lists of such values, mostly cookies, as header dumps write them, also inside a quoted JSON string or cut off at the end.
  [
    /("[A-Za-z0-9_-]{0,40}(?:token|(?:api|access|private|secret|signing|encryption|master|account|license)[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)"\s*:\s*)\[\s*(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)[\s,]*)+\]?/gi,
    '$1["[REDACTED]"]',
  ],
  [
    /((?<!\\)(\\{1,15})"[A-Za-z0-9_-]{0,40}(?:token|(?:api|access|private|secret|signing|encryption|master|account|license)[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*)\[(?:\s|\\{1,15}[nrt])*(?:\2"[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)(?:[\s,]|\\{1,15}[nrt])*)+\]?/gi,
    '$1[$2"[REDACTED]$2"]',
  ],
  // {"name":"DB_PASSWORD","value":"..."} pairs, as Kubernetes and CI tools list variables; also inside a quoted JSON string or cut off at the end.
  [
    /("(?:name|key)"\s*:\s*"[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?)"\s*,\s*"value"\s*:\s*)"(?:\\.|[^"\\])*(?:"|\\?$)/gi,
    '$1"[REDACTED]"',
  ],
  [
    /((?<!\\)(\\{1,15})"(?:name|key)\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*\2"[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?)\2"(?:\s|\\{1,15}[nrt])*,(?:\s|\\{1,15}[nrt])*\2"value\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*\2")[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)/gi,
    '$1[REDACTED]$2"',
  ],
  // The same pair in YAML.
  [
    /^([ \t-]*name:[ \t]*["']?[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?)["']?[ \t]*\r?\n[ \t]*value:[ \t]*)[^\s][^\r\n]*/gim,
    '$1[REDACTED]',
  ],
  // A field of a printed Python or JavaScript object.
  [
    /('[A-Za-z0-9_-]{0,40}(?:token|(?:api|access|private|secret|signing|encryption|master|account|license)[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)'\s*:\s*)'(?:\\.|[^'\\\n])*'?/gi,
    "$1'[REDACTED]'",
  ],
  // Query parameters, including presigned storage URL signatures.
  [
    /([?&](?:token|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|x-amz-(?:signature|credential|security-token)|signature|sig)=)[^&#\s]+/gi,
    '$1[REDACTED]',
  ],
  [
    /(?:\b|(?<=\\[nrt]))(authorization[ \t]*:[ \t]*Basic\s+)[A-Za-z0-9._~+/-]+=*/gi,
    '$1[REDACTED]',
  ],
  [/(?:\b|(?<=\\[nrt]))(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]'],
  // Elasticsearch keys are sent encoded, so the stored value may not match. A short value needs a digit, so "ApiKey authentication_error" stays readable.
  [
    /(?:\b|(?<=\\[nrt]))(ApiKey\s+)(?:[A-Za-z0-9._~+/-]{40,}|(?=[A-Za-z._~+/-]*\d)[A-Za-z0-9._~+/-]{20,})=*/gi,
    '$1[REDACTED]',
  ],
  // KEY=value whose name ends in a secret word, "_" or "-" separated (DB_PASSWORD, AWS_SECRET_ACCESS_KEY, client_secret).
  // The value may be quoted, also inside a JSON string, and a cut-off one runs to the end of the line.
  // A quote before the end of a JSON object or before its next field closes the string around the name: there is no value.
  // Ending, not containing, so diagnostic names such as token_count or secret_name stay readable.
  [
    /(?:\b|(?<=\\[nrt]))((?:[A-Za-z0-9]{1,30}[_-]){0,4}(?:token|api[_-]?key|key|secret|password|passwd|pwd|pass|pgpassword))\s*[:=]\s*(?:"(?!\s*(?:[}\]][\s}\]]*)?(?:,\s*\\*["{[]|$))(?:\\.|[^"\\\n])*"?|(\\{1,15})"(?!\s*(?:[}\]][\s}\]]*)?(?:,\s*\\*["{[]|$))[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)|'[^'\n]*'?|\[REDACTED\]|(?!\\{1,15}")[^\s,;"']+)/gi,
    '$1=[REDACTED]',
  ],
  // camelCase names (clientSecret, apiKey, dbPassword); case-sensitive so "monkey" or "bypass" stay untouched.
  [
    /(?:\b|(?<=\\[nrt]))([a-z][a-z0-9]{0,30}(?:Token|Secret|Password|Passwd|Pwd|Pass|ApiKey|Key))\s*[:=]\s*(?:"(?!\s*(?:[}\]][\s}\]]*)?(?:,\s*\\*["{[]|$))(?:\\.|[^"\\\n])*"?|(\\{1,15})"(?!\s*(?:[}\]][\s}\]]*)?(?:,\s*\\*["{[]|$))[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)|'[^'\n]*'?|\[REDACTED\]|(?!\\{1,15}")[^\s,;"']+)/g,
    '$1=[REDACTED]',
  ],
  [
    /(?:\b|(?<=\\[nrt]))(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g,
    '[REDACTED_GITHUB_TOKEN]',
  ],
  [
    /(?:\b|(?<=\\[nrt]))xox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    '[REDACTED_SLACK_TOKEN]',
  ],
  [/(?:\b|(?<=\\[nrt]))A[KS]IA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_ACCESS_KEY]'],
  [
    /(?:\b|(?<=\\[nrt]))AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
    '[REDACTED_API_KEY]',
  ],
  [
    /(?:\b|(?<=\\[nrt]))(?:github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|sntrys_[A-Za-z0-9_=+/-]{20,}|[rs]k_live_[A-Za-z0-9]{16,})/g,
    '[REDACTED_API_KEY]',
  ],
  [
    /(?:\b|(?<=\\[nrt]))https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/gi,
    '[REDACTED_SLACK_WEBHOOK]',
  ],
  // Lookarounds (not \b) keep this linear: "-" is a class member, so \b would restart a scan at every "-eyJ".
  [
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
    '[REDACTED_JWT]',
  ],
  [/(?:\b|(?<=\\[nrt]))sk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_API_KEY]'],
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    '[REDACTED_PRIVATE_KEY]',
  ],
  // Chat webhook URLs carry their secret in the path (Discord, Microsoft Teams, Telegram bot token).
  [
    /(?:\b|(?<=\\[nrt]))https?:\/\/(?:[a-z0-9-]+\.)*discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[^\s"'<>\\]+/gi,
    '[REDACTED_WEBHOOK_URL]',
  ],
  [
    /(?:\b|(?<=\\[nrt]))https?:\/\/[a-z0-9.-]+\.(?:webhook\.office\.com|logic\.azure\.com|powerplatform\.com)(?::\d+)?\/[^\s"'<>\\]+/gi,
    '[REDACTED_WEBHOOK_URL]',
  ],
  [/(?:\b|(?<=\\[nrt]))bot\d{5,}:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED]'],
  [
    /(?:\b|(?<=\\[nrt]))https?:\/\/hooks\.slack\.com\/(?:workflows|triggers)\/[^\s"'<>\\]+/gi,
    '[REDACTED_WEBHOOK_URL]',
  ],
  [
    /(?:\b|(?<=\\[nrt]))https?:\/\/outlook\.office(?:365)?\.com\/webhook\/[^\s"'<>\\]+/gi,
    '[REDACTED_WEBHOOK_URL]',
  ],
  [
    /(?:\b|(?<=\\[nrt]))(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g,
    '[REDACTED_KEY]',
  ],
  // Supercheck's own credentials: CLI and recorder keys (sck_live_, sck_test_), trigger keys (sck_trigger_), and job keys.
  [
    /(?:\b|(?<=\\[nrt]))sck_(?:live|test|trigger)_[A-Za-z0-9_-]{8,}/g,
    '[REDACTED_KEY]',
  ],
  [/(?:\b|(?<=\\[nrt]))job_[a-f0-9]{24,}/gi, '[REDACTED_KEY]'],
  // Heartbeat ping URLs carry their token in the path; strip the path segment and any bare token.
  [/\/api\/heartbeat\/[^\s/?#"'<>\\]+/gi, '/api/heartbeat/[REDACTED]'],
  [/(?:\b|(?<=\\[nrt]))hb_[0-9a-f]{32}\b/gi, '[REDACTED_KEY]'],
];

const HEADER_TOKENS =
  /(?<!\\)(\\*)"|(?<!\\)\\+[rn]|[\r\n]|(?:\b|(?<=\\[nrt]))(?:set-cookie|cookie|(?:proxy-)?(authorization))[ \t]*:[ \t]*(?:(?:\r?\n|(?:\\r)?\\n)[ \t]+(?=(?:Bearer|Basic|Digest|Token)[ \t]))?/gi;
// What follows a quote that ends a JSON string.
const AFTER_STRING = /\s*(?:[}\]][\s}\]]*)?(?:,\s*\\*["{[]|$)/y;
const ONE_TOKEN_SCHEME =
  /(?:Bearer|Basic)[ \t]+(?:[A-Za-z0-9._~+/-]+=*|\[REDACTED\])(?![^\s"'\\,;)}\]])/iy;
const OTHER_SCHEME =
  /(?:Bearer|Basic|ApiKey|Digest|Negotiate|NTLM|Token|AWS4-HMAC-SHA256)[ \t]+/iy;

/**
 * Hides what cookie and authorization headers hold, to the end of the line, real or escaped, or of the JSON string they are in.
 * A quote inside the value must not end it, so the pass keeps track of the quotes that are open: at each depth of JSON
 * in JSON a quote has more backslashes. Bearer and Basic values are one word, and the rules below hide only that.
 */
function redactHeaders(text: string): string {
  let out = '';
  let copied = 0;
  let valueStart = -1;
  let inQuotedPart = false;
  const open: number[] = [];
  const endValue = (end: number) => {
    if (end > valueStart) {
      out += `${text.slice(copied, valueStart)}[REDACTED]`;
      copied = end;
    }
    valueStart = -1;
    inQuotedPart = false;
  };
  for (const match of text.matchAll(HEADER_TOKENS)) {
    const end = match.index + match[0].length;
    if (match[1] !== undefined) {
      const slashes = match[1].length;
      // More backslashes than the depth are escaped ones that end the string's text.
      const closes = (depth: number) =>
        slashes < depth || (slashes - depth) % (2 * depth + 2) === 0;
      if (valueStart >= 0) {
        if (open.length === 0 || !closes(open[open.length - 1])) continue;
        // A stray quote earlier in the line can look open: a quoted cookie value (`a="x"`) does not end the header.
        AFTER_STRING.lastIndex = end;
        if (
          inQuotedPart ||
          (text[match.index - 1] === '=' && !AFTER_STRING.test(text))
        ) {
          inQuotedPart = !inQuotedPart;
          continue;
        }
        endValue(end - 1 - Math.min(slashes, open[open.length - 1]));
      }
      while (open.length > 0 && slashes < open[open.length - 1]) open.pop();
      if (open.length > 0 && closes(open[open.length - 1])) open.pop();
      else open.push(slashes);
    } else if (/[\r\n]$|^\\/.test(match[0])) {
      if (valueStart >= 0) endValue(match.index);
      if (!match[0].startsWith('\\')) open.length = 0;
    } else if (valueStart < 0) {
      valueStart = end;
      if (!match[2]) continue;
      ONE_TOKEN_SCHEME.lastIndex = end;
      OTHER_SCHEME.lastIndex = end;
      const folded = /[\\\n]/.test(match[0]);
      if (!folded && ONE_TOKEN_SCHEME.test(text)) valueStart = -1;
      else if (OTHER_SCHEME.test(text)) valueStart = OTHER_SCHEME.lastIndex;
    }
  }
  if (valueStart >= 0) endValue(text.length);
  return out + text.slice(copied);
}

/** Hides credentials that can be recognised by their form or by the name before them. */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    redactHeaders(text),
  );
}
