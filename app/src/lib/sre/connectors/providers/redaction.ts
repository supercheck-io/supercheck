// Shared by the app and the Private Agent worker, see provider-core.ts.
// Rules start with (?:\b|(?<=\\[nrt])): in JSON text the letter of an escaped line break hides the word boundary.
const anyCase = (words: string) =>
  words.replace(
    /[a-z]/gi,
    (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`,
  );
/** A quoted value, also inside a JSON string (the closing quote then has as many backslashes), or cut off at the end of its line. */
const QUOTED = String.raw`(?:"(?:\\.|[^"\\\n])*"?|(?<depth>\\{1,15})"[^\n]*?(?:(?<!\\)(?:\k<depth>\k<depth>\\\\)*\k<depth>"|(?=\n)|$)|'(?:\\.|[^'\\\n])*'?)`;
const VALUE_NAME = `(?:${anyCase('token|key|secret|password')})[ \\t]*=[ \\t]*`;
/** The start of a name=value field. A value that ends in "=" before a closing quote is not one. */
const FIELD = String.raw`[A-Za-z_][\w.-]*=(?:\\*["'](?=[^\s"'\\,;)}\]])|[\w[{-])`;
/**
 * An auth scheme with its value: one word, quoted, or named (Token token="..."). A field after the scheme is the next
 * one, not its value. Any case without the "i" flag, because the camelCase rule needs case.
 */
const AUTH_VALUE =
  String.raw`(?:${VALUE_NAME}(?=\S)|` +
  `(?:${anyCase('bearer|basic|apikey|digest|negotiate|ntlm|token|splunk|geniekey')})[ \\t]+` +
  String.raw`(?:${VALUE_NAME}(?=\S)|(?!${FIELD})))(?:${QUOTED}|[^\s,;"'\\]+)`;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // The password may contain "/" or "@": greedy to the last "@" before whitespace (bounded, so still linear); a port (then / ? # , or space) is not a password; an IPv6 bracket host is not a user.
  // One cut off before its "@" runs to the end of its line, real or escaped, or to a mark that says text was cut.
  // scheme://user:password@host keeps scheme, user and host; must run before the email pattern, which needs a dotted host.
  [
    /(?:\b|(?<=\\[nrt]))([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@[]{0,200}:)(?!\d{1,5}(?:[/?#,\s]|\\{1,15}[nrt]|[.:;…]+(?:\s|$)|$))(?:[^\s]{1,500}(@)|[^\s"')}\]>]{1,500}?(?:(?=[\r\n]|\\{1,15}[rn]|[ \t]*\[TRUNCATED\]|$)|(?<=\.{3}|…)))/gi,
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
  // A number as the value, such as a PIN.
  [
    /("[A-Za-z0-9_-]{0,40}(?:token|(?:api|access|private|secret|signing|encryption|master|account|license)[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)"\s*:\s*)-?\d[\d.eE+-]*/gi,
    '$1"[REDACTED]"',
  ],
  [
    /((?<!\\)(\\{1,15})"[A-Za-z0-9_-]{0,40}(?:token|(?:api|access|private|secret|signing|encryption|master|account|license)[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*)-?\d[\d.eE+-]*/gi,
    '$1$2"[REDACTED]$2"',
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
  // {"name":"DB_PASSWORD","value":"..."} pairs, as Kubernetes and CI tools list variables and browsers list headers; also inside a quoted JSON string or cut off at the end.
  [
    /("(?:name|key)"\s*:\s*"[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?|cookie|authorization)"\s*,\s*"value"\s*:\s*)(?:"(?:\\.|[^"\\])*(?:"|\\?$)|-?\d[\d.eE+-]*)/gi,
    '$1"[REDACTED]"',
  ],
  [
    /((?<!\\)(\\{1,15})"(?:name|key)\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*\2"[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?|cookie|authorization)\2"(?:\s|\\{1,15}[nrt])*,(?:\s|\\{1,15}[nrt])*\2"value\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*\2")[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)/gi,
    '$1[REDACTED]$2"',
  ],
  // The same pair with its value first.
  [
    /("value"\s*:\s*)(?:"(?:\\.|[^"\\])*"|-?\d[\d.eE+-]*)(?=\s*,\s*"(?:name|key)"\s*:\s*"[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?|cookie|authorization)")/gi,
    '$1"[REDACTED]"',
  ],
  // The same pair in YAML.
  [
    /^([ \t-]*name:[ \t]*["']?[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?|cookie|authorization)["']?[ \t]*\r?\n([ \t]*)value:[ \t]*)(?:[|>][^\r\n]*(?:\r?\n(?:[ \t]*(?=\r?\n)|\2[ \t]+[^\r\n]*))*|[^\s][^\r\n]*)/gim,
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
  [
    new RegExp(
      String.raw`(?:\b|(?<=\\[nrt]))(Bearer\s+)(?:${VALUE_NAME}(?:${QUOTED}|[A-Za-z0-9._~+/-]+=*)|[A-Za-z0-9._~+/-]+=*)`,
      'gi',
    ),
    '$1[REDACTED]',
  ],
  // The proof in a Digest header.
  [/(\bresponse=\\*"?)[a-f0-9]{32,128}/gi, '$1[REDACTED]'],
  // Elasticsearch keys are sent encoded, so the stored value may not match. A short value needs a digit, so "ApiKey authentication_error" stays readable.
  [
    /(?:\b|(?<=\\[nrt]))(ApiKey\s+)(?:[A-Za-z0-9._~+/-]{40,}|(?=[A-Za-z._~+/-]*\d)[A-Za-z0-9._~+/-]{20,})=*/gi,
    '$1[REDACTED]',
  ],
  // KEY=value whose name ends in a secret word, "_" or "-" separated (DB_PASSWORD, AWS_SECRET_ACCESS_KEY, client_secret).
  // The value may be quoted, also inside a JSON string, and a cut-off one runs to the end of the line.
  // An auth scheme before the value ("Basic abc...") is hidden with it. Authorization is here for "=" only: the header rule has ":".
  // Ending, not containing, so diagnostic names such as token_count or secret_name stay readable.
  [
    new RegExp(
      String.raw`(?:\b|(?<=\\[nrt]))((?:[A-Za-z0-9]{1,30}[_-]){0,4}(?:token|api[_-]?key|key|secret|password|passwd|pwd|pass|pgpassword|authorization(?=\s*=)))\s*[:=]\s*(?:"(?:\\.|[^"\\\n])*"?|(\\{1,15})"[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)|'[^'\n]*'?|\[REDACTED\]|${AUTH_VALUE}|[^\s,;"']+)`,
      'gi',
    ),
    '$1=[REDACTED]',
  ],
  // camelCase names (clientSecret, apiKey, dbPassword); case-sensitive so "monkey" or "bypass" stay untouched.
  [
    new RegExp(
      String.raw`(?:\b|(?<=\\[nrt]))([a-z][a-z0-9]{0,30}(?:Token|Secret|Password|Passwd|Pwd|Pass|ApiKey|Key))\s*[:=]\s*(?:"(?:\\.|[^"\\\n])*"?|(\\{1,15})"[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)|'[^'\n]*'?|\[REDACTED\]|${AUTH_VALUE}|[^\s,;"']+)`,
      'g',
    ),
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

/** A YAML field whose value is the indented block below it. Before the header rule, which would hide only the block's mark. */
const YAML_BLOCK =
  /^(([ \t]*)(?:-[ \t]+)?["']?[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?|cookie|authorization)["']?:[ \t]*)[|>][^\r\n]*(?:\r?\n(?:[ \t]*(?=\r?\n)|\2[ \t]+[^\r\n]*))*/gim;

const SCHEME =
  '(?:Bearer|Basic|ApiKey|Digest|Negotiate|NTLM|Token|AWS4-HMAC-SHA256)[ \\t]+';
/**
 * Cookie and authorization headers, to the end of the line, real or escaped. Only a quote right before the header's name
 * (curl -H "Cookie: ...") can end one sooner: any other may belong to the value.
 * Bearer and Basic values are one word, and the rules above hide only that.
 */
const HEADER_NAME =
  String.raw`(?:\b|(?<=\\[nrt]))((?:set-cookie|cookie|(?:proxy-)?authorization(?![ \t]*:[ \t]*(?:Bearer|Basic)[ \t]+(?:[A-Za-z0-9._~+/-]+=*|\[REDACTED\])(?![^\s"'\\,;)}\]])))[ \t]*:[ \t]*` +
  `(?:(?:\\r?\\n|(?:\\\\r)?\\\\n)[ \\t]+(?=${SCHEME}))?(?:${SCHEME})?)`;
const LINE_END = String.raw`(?<!\\)\\{1,15}[rn]|[\r\n]|$`;
const HEADER = new RegExp(
  String.raw`((?<!\\)\\{0,15}["'])${HEADER_NAME}([^\r\n]*?)(?=(?<!\\)\1|${LINE_END})` +
    `|${HEADER_NAME}([^\\r\\n]*?)(?=${LINE_END})`,
  'gi',
);

/** The rules that need a field's name and its value. */
const JSON_FIELDS = SECRET_PATTERNS.filter(([pattern]) =>
  pattern.source.startsWith('("'),
);

/** JSON is cleaned one string at a time, so a quote inside a secret is never mistaken for the end of its string. */
function redactJson(
  text: string,
  extra: Array<[RegExp, string]>,
): string | null {
  if (!/^\s*[{["]/.test(text)) return null;
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const cleaned = text.replace(/"(?:\\.|[^"\\])*"/g, (literal) => {
    const value = JSON.parse(literal) as string;
    const out = redactSecrets(value, extra);
    return out === value ? literal : JSON.stringify(out);
  });
  return JSON_FIELDS.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    cleaned,
  );
}

/** Hides credentials that can be recognised by their form or by the name before them. */
export function redactSecrets(
  text: string,
  extra: Array<[RegExp, string]> = [],
): string {
  return (
    redactJson(text, extra) ??
    [...SECRET_PATTERNS, ...extra].reduce(
      (current, [pattern, replacement]) =>
        current.replace(pattern, replacement),
      text
        .replace(YAML_BLOCK, '$1[REDACTED]')
        .replace(
          HEADER,
          (all: string, quote = '', quotedName, quotedValue, name, value) =>
            quotedValue || value
              ? `${quote}${quotedName ?? name}[REDACTED]`
              : all,
        ),
    )
  );
}
