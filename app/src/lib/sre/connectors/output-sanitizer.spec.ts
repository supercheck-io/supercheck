import { connectorCredentialSecrets, redactConnectorText, redactExactSecrets, redactStoredEvidence, sanitizeConnectorEvidence } from "./output-sanitizer";
import { type ConnectorEvidenceItem } from "./connector-base";

const item: ConnectorEvidenceItem = {
  id: "evidence_1",
  source: "github",
  sourceUri: "https://api.github.com/repos/acme/app?access_token=ghp_abcdefghijklmnopqrstuvwxyz",
  title: "Deploy by alice@example.com",
  summary: "Authorization: Bearer secret-token-123 caused no issue",
  rawContent: "password=hunter2 api_key=super-secret ghp_abcdefghijklmnopqrstuvwxyz",
  evidenceType: "deployment",
  metadata: {
    timestamp: new Date("2026-06-21T10:00:00.000Z"),
    tags: ["deploy"],
  },
  citation: {
    connectorId: "connector_1",
    query: "token=ghp_abcdefghijklmnopqrstuvwxyz",
    resultHash: "hash_1",
  },
};

describe("sanitizeConnectorEvidence", () => {
  const logRow = (id: string, line: string, second: number): ConnectorEvidenceItem => ({
    ...item,
    id,
    source: "loki",
    title: `Loki log: ${line}`,
    summary: "service=checkout",
    rawContent: line,
    evidenceType: "log",
    metadata: { timestamp: new Date(Date.UTC(2026, 11, 3, 10, 0, second)), severity: "error", tags: ["loki"] },
  });

  it("groups repeated log lines before the row cap and reports the raw row count", () => {
    const burst = Array.from({ length: 8 }, (_, i) => logRow(`burst-${i}`, `ERROR timeout request=${1000000000 + i}`, 50 - i));
    const result = sanitizeConnectorEvidence([...burst, logRow("root", "ERROR pool exhausted", 1)], { maxRows: 2 });
    expect(result.items.map((row) => row.id)).toEqual(["burst-0", "root"]);
    expect(result.items[0].summary).toBe("×8 · first 10:00:43 · last 10:00:50 UTC · service=checkout");
    expect(result.rawCount).toBe(9);
    expect(result.truncated).toBe(false);
  });

  it("still redacts the representative of a grouped line", () => {
    const secret = "AKIAABCDEFGHIJKLMNOP";
    const rows = [logRow("a", `ERROR auth failed key ${secret} at 10:00:02`, 2), logRow("b", `ERROR auth failed key ${secret} at 10:00:01`, 1)];
    const [row] = sanitizeConnectorEvidence(rows).items;
    expect(row.summary).toMatch(/^×2 /);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row.rawContent).toContain("[REDACTED_AWS_ACCESS_KEY]");
  });

  it("flags a log search that filled its fetch size as truncated", () => {
    const rows = Array.from({ length: 100 }, (_, i) => logRow(`r-${i}`, `ERROR same request=${1000000000 + i}`, i % 60));
    const result = sanitizeConnectorEvidence(rows, { maxRows: 5 });
    expect(result.items).toHaveLength(1);
    expect(result.rawCount).toBe(100);
    expect(result.truncated).toBe(true);
    expect(sanitizeConnectorEvidence(rows.slice(0, 99), { maxRows: 5 }).truncated).toBe(false);
  });

  it("redacts titles before clipping so a key cut at the limit is still caught", () => {
    const title = `${"x".repeat(190)} AKIAABCDEFGHIJKLMNOP`;
    const [row] = sanitizeConnectorEvidence([{ ...item, title }]).items;
    expect(row.title).not.toMatch(/AKIA/);
    expect(row.title.length).toBeLessThanOrEqual(200);
  });

  it("redacts JSON secret fields including escaped quotes before persistence", () => {
    const rawContent = JSON.stringify({
      password: 'private "quoted" value',
      access_token: "fixture-token",
      apiKey: "fixture-key",
      message: "Useful diagnostic evidence",
    });
    const result = sanitizeConnectorEvidence([{ ...item, rawContent }]);
    expect(JSON.parse(result.items[0].rawContent!)).toEqual({
      password: "[REDACTED]",
      access_token: "[REDACTED]",
      apiKey: "[REDACTED]",
      message: "Useful diagnostic evidence",
    });
  });

  it("redacts secrets and PII before returning connector evidence", () => {
    const result = sanitizeConnectorEvidence([item], { maxRows: 10, maxBytes: 10_000, maxSeconds: 10 });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].title).toBe("Deploy by [REDACTED_EMAIL]");
    expect(result.items[0].summary).toBe("Authorization: Bearer [REDACTED] caused no issue");
    expect(result.items[0].rawContent).not.toContain("hunter2");
    expect(result.items[0].rawContent).not.toContain("ghp_");
    expect(result.resultHash).toHaveLength(64);
  });

  it("redacts the connector's own secret values that no pattern recognises, and keeps identifiers", () => {
    const credential = {
      secret: "Opaque9Q7x\n",
      applicationKey: "AppKey77zz",
      headerName: "X-Custom-Auth",
      region: "us-east-1",
      tenantId: "tenant-0000-1111",
      port: 4318,
      nested: { a: "deep-secret" },
    };
    const secrets = connectorCredentialSecrets(credential);
    expect(secrets).toEqual(["Opaque9Q7x\n", "Opaque9Q7x", "AppKey77zz"]);
    const [row] = sanitizeConnectorEvidence(
      [{
        ...item,
        sourceUri: "https://console.example/us-east-1/tenant-0000-1111?q=Opaque9Q7x",
        title: "echo Opaque9Q7x",
        summary: "header X-Custom-Auth: Opaque9Q7xOpaque9Q7x app AppKey77zz in us-east-1",
        rawContent: "value Opaque9Q7x",
        citation: { ...item.citation, query: "search Opaque9Q7x" },
      }],
      {},
      secrets,
    ).items;
    expect(JSON.stringify(row)).not.toMatch(/Opaque9Q7x|AppKey77zz/);
    // Identifiers stay readable so links and summaries keep working.
    expect(row.summary).toContain("X-Custom-Auth");
    expect(row.summary).toContain("us-east-1");
    expect(row.sourceUri).toContain("tenant-0000-1111");
  });

  it("redacts the leading part of a secret that a provider clipped at the end of a title", () => {
    const [row] = sanitizeConnectorEvidence([{ ...item, title: "auth failed for key Opaque9Q" }], {}, ["Opaque9Q7xZZ"]).items;
    expect(row.title).toBe("auth failed for key [REDACTED]");
    // A three-character overlap is too common to treat as a secret.
    const [plain] = sanitizeConnectorEvidence([{ ...item, title: "status Opa" }], {}, ["Opaque9Q7xZZ"]).items;
    expect(plain.title).toBe("status Opa");
  });

  it.each([
    ["Information", "info"],
    ["INFORMATIONAL", "info"],
    ["error", "error"],
    ["NOTICE_LEVEL_7", "NOTICE_LEV"],
    ["warn\u0000ing", "warning"],
  ])("stores log level %j within the 10 characters the database keeps", (severity, expected) => {
    const [row] = sanitizeConnectorEvidence([{ ...item, metadata: { ...item.metadata, severity } }]).items;
    expect(row.metadata.severity).toBe(expected);
  });

  it("cleans tags like every other text", () => {
    const tags = ["app:api", `token:ghp_${"a1".repeat(18)}`, "service:check\u0000out"];
    const [row] = sanitizeConnectorEvidence([{ ...item, metadata: { ...item.metadata, tags } }]).items;
    expect(row.metadata.tags?.[0]).toBe("app:api");
    expect(JSON.stringify(row.metadata.tags)).not.toMatch(/ghp_|\\u0000/);
  });

  it("enforces row limits", () => {
    const result = sanitizeConnectorEvidence([item, { ...item, id: "evidence_2" }], {
      maxRows: 1,
      maxBytes: 10_000,
      maxSeconds: 10,
    });

    expect(result.items).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  it("neutralizes unsafe evidence link schemes", () => {
    const result = sanitizeConnectorEvidence(
      [{ ...item, sourceUri: "javascript:alert(1)" }],
      { maxRows: 10, maxBytes: 10_000, maxSeconds: 10 },
    );

    expect(result.items[0].sourceUri).toBe("#");
  });
});

describe("redactConnectorText", () => {
  it.each(["ApiKey authentication failed", "ApiKey authentication_error", "ApiKey authentication_exception: unable to authenticate"])(
    "keeps prose about ApiKey authentication readable (%s)",
    (text) => {
      expect(redactConnectorText(text)).toBe(text);
    },
  );

  it.each([
    ["AWS access key", "key AKIAIOSFODNN7EXAMPLE used", "AKIAIOSFODNN7EXAMPLE"],
    ["JWT", "auth eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk end", "eyJhbGciOiJIUzI1NiJ9"],
    ["Elasticsearch API key header", "Authorization: ApiKey VnVhQ2ZHY0JDZGJrUW0tZTVhT3g6dWkybHAyYXhUTm1zeWFrdzl0dk5udw== sent", "VnVhQ2ZHY0JDZGJrUW0tZTVhT3g6dWkybHAyYXhUTm1zeWFrdzl0dk5udw"],
    ["short ApiKey value", "ApiKey abcdefghij1klmnopqrst sent", "abcdefghij1klmnopqrst"],
    ["long ApiKey value without a digit", `ApiKey ${"abcdefghij".repeat(4)} sent`, "abcdefghij"],
    ["API key", "using sk-abcdefghijklmnopqrstuvwxyz123456 now", "sk-abcdefghijklmnopqrstuvwxyz123456"],
    ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY----- tail", "MIIEabc"],
  ])("redacts %s", (_name, input, secret) => {
    const redacted = redactConnectorText(input);
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain("[REDACTED");
  });

  it("replaces NUL characters, which Postgres cannot store", () => {
    expect(redactConnectorText("disk \u0000 error")).toBe("disk \uFFFD error");
  });

  it("still redacts email addresses", () => {
    expect(redactConnectorText("contact jane.doe+ops@example.co.uk now")).toBe("contact [REDACTED_EMAIL] now");
  });

  it("leaves ordinary log text untouched", () => {
    expect(redactConnectorText("GET /health 200 in 12ms")).toBe("GET /health 200 in 12ms");
  });

  it("redacts adversarial dash-separated input in linear time", () => {
    const hostile = "-eyJ".repeat(40_000);
    const started = Date.now();
    redactConnectorText(hostile);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("redactConnectorText connection strings", () => {
  it.each([
    ["postgres://user:s3cret@db:5432/x", "postgres://user:[REDACTED]@db:5432/x"],
    ["postgres://user:s3cret@db.example.com:5432/x", "postgres://user:[REDACTED]@db.example.com:5432/x"],
    ["redis://admin:hunter2@cache.internal/0", "redis://admin:[REDACTED]@cache.internal/0"],
    ["redis://:pw@host:6379", "redis://:[REDACTED]@host:6379"],
    ["postgres://user:pa/ss@host/db", "postgres://user:[REDACTED]@host/db"],
    ["postgres://u:p@ss@h/db", "postgres://u:[REDACTED]@h/db"],
    ["https://ghp_xxx@github.com/a/b", "https://[REDACTED]@github.com/a/b"],
    ["https://glpat-abc123@gitlab.com", "https://[REDACTED]@gitlab.com"],
    [`https://${"a1b2c3d4".repeat(4)}@api.example.com`, "https://[REDACTED]@api.example.com"],
  ])("redacts only the password in %s", (input, expected) => {
    expect(redactConnectorText(input)).toBe(expected);
  });

  it("does not treat a port followed by a comma as a password (the email is still redacted)", () => {
    expect(redactConnectorText("https://example.com:8080,owner@acme.io")).toBe("https://example.com:8080,[REDACTED_EMAIL]");
  });

  it("leaves URLs without credentials unchanged", () => {
    for (const url of ["https://example.com:8443/path?a=1", "http://db:5432/x", "https://example.com:8443/p?e=a@localhost", "http://[::1]:8080/path?x=a@b"]) {
      expect(redactConnectorText(url)).toBe(url);
    }
  });
});

describe("redactConnectorText secret shapes", () => {
  it.each([
    "DB_PASSWORD=hunter2xyz",
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIbPxRfiCYEXAMPLEKEY",
    "SECRET_KEY=hunter2xyz",
    "client_secret=hunter2xyz",
    '{"clientSecret":"hunter2xyz","db_password":"hunter2xyz","accessToken":"hunter2xyz"}',
    '{"credentials":"hunter2xyz","Authorization":"hunter2xyz"}',
    "GET http://rustfs:9000/b/trace.zip?X-Amz-Credential=hunter2xyz&X-Amz-Signature=hunter2xyz",
    "https://x.example.com/f?sig=hunter2xyz",
    "key AI" + "zaSyA-hunter2xyz0123456789abcdefghijk",
    "https://hooks.slack.com/services/T000/B000/hunter2xyz",
    "push with github_pat_hunter2xyz0123456789abcdef",
    "token glpat-hunter2xyz0123456789ab",
    "dsn sntrys_hunter2xyz0123456789abcdef",
    "charge sk_live_hunter2xyz0123456789",
    "Authorization: Basic aHVudGVyMnh5ejpodW50ZXIyeHl6",
    "clientSecret=hunter2xyz private_key=hunter2xyz DB_PASS=hunter2xyz",
    "key AI" + "zaSy0123456789abcdefghijklmnopqrstuv-",
  ])("redacts %s", (input) => {
    expect(redactConnectorText(input)).not.toMatch(/hunter2xyz|AIzaSy|aHVudGVy|wJalr/);
  });

  it.each([
    ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIbPxRfiCYEXAMPLEKEY done", "AWS_SECRET_ACCESS_KEY=[REDACTED] done"],
    ['DB_PASSWORD="hunter2 xyz" done', "DB_PASSWORD=[REDACTED] done"],
    ["password: 'p@ss;w,rd' done", "password=[REDACTED] done"],
    ["clientSecret=hunter2xyz done", "clientSecret=[REDACTED] done"],
  ])("redacts the whole value: %s", (input, expected) => {
    expect(redactConnectorText(input)).toBe(expected);
  });

  it("redacts a number, also in a quoted JSON string, and keeps counts", () => {
    expect(redactConnectorText('{"password":482917,"pin":1,"token_count":5}')).toBe('{"password":"[REDACTED]","pin":1,"token_count":5}');
    expect(redactConnectorText('[{"name":"DB_PASSWORD","value":482917},{"value":482917,"name":"DB_PASSWORD"},{"name":"RETRIES","value":3}]')).toBe('[{"name":"DB_PASSWORD","value":"[REDACTED]"},{"value":"[REDACTED]","name":"DB_PASSWORD"},{"name":"RETRIES","value":3}]');
    const quoted = String.raw`{\"password\": 482917, \"retries\": 3}`;
    expect(redactConnectorText(quoted)).toBe(String.raw`{\"password\": \"[REDACTED]\", \"retries\": 3}`);
  });

  it("keeps JSON fields whose names only contain a secret word", () => {
    const json = '{"tokenizer":"gpt","token_count":"5","secret_name":"db"}';
    expect(redactConnectorText(json)).toBe(json);
  });

  it("leaves names that only contain a secret word as a substring alone", () => {
    const text = "tokenizer=fast monkey=banana bypass=on token_count: 5 password_policy: strong secret_name: foo";
    expect(redactConnectorText(text)).toBe(text);
  });
});

it("redacts the leading part of a secret that a provider cut short and marked with an ellipsis", () => {
  const secret = "Zq81opaqueSourceTokenValue";
  for (const mark of ["", "...", "…", "... (code 400)"]) {
    const text = redactExactSecrets(`Splunk rejected the search: session ${secret.slice(0, 14)}${mark}`, [secret]);
    expect(text).toBe(`Splunk rejected the search: session [REDACTED]${mark}`);
  }
  expect(redactExactSecrets("Loading... done", [secret])).toBe("Loading... done");
});

describe("secret fields inside a quoted JSON string", () => {
  const nest = (value: unknown, depth: number): string => (depth === 0 ? JSON.stringify(value) : nest({ message: JSON.stringify(value) }, depth - 1));

  it.each([1, 2])("hides the value and keeps the other fields, %s deep", (depth) => {
    const out = redactConnectorText(nest({ status: 401, dbPassword: 'fake "quoted" value', path: "/pay" }, depth));
    expect(out).not.toMatch(/fake|quoted|value/);
    expect(out).toContain("401");
    expect(out).toContain("/pay");
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it.each([1, 2, 3])("hides the next secret when a value ends in a backslash, %s deep", (depth) => {
    const out = redactConnectorText(nest({ password: "fake-a\\", token: "fake-b", path: "/pay" }, depth));
    expect(out).not.toMatch(/fake-/);
    expect(out).toContain("/pay");
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("hides a value that was cut off, up to the end of its line", () => {
    expect(redactConnectorText('{"message":"{\\"password\\":\\"fake-val\nnext line')).toMatch(/^[^\n]*\[REDACTED\][^\n]*\nnext line$/);
  });

  it("leaves other names alone and stays linear", () => {
    const plain = nest({ tokenizer: "gpt", token_count: "5" }, 1);
    expect(redactConnectorText(plain)).toBe(plain);
    const start = Date.now();
    redactConnectorText("\\".repeat(60_000));
    redactConnectorText('\\"password\\":\\"'.repeat(4_000));
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe("secrets stored as name and value pairs", () => {
  it.each([
    JSON.stringify({ env: [{ name: "DB_PASSWORD", value: "hunter2-prod-pw" }] }),
    JSON.stringify({ annotation: JSON.stringify({ env: [{ name: "stripeApiKey", value: "hunter2 \"x\" y" }] }) }),
    JSON.stringify([{ name: "AWS_SECRET_ACCESS_KEY", value: "hunter2/abc" }], null, 2),
  ])("hides the value in %s", (text) => {
    const out = redactConnectorText(text);
    expect(out).not.toMatch(/hunter2|prod-pw|\/abc/);
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("hides a value that was cut off when the text was saved", () => {
    const plain = JSON.stringify({ env: [{ name: "DB_PASSWORD", value: "hunter2-prod-pw" }] });
    const quoted = JSON.stringify({ annotation: plain });
    for (const text of [plain, quoted]) {
      for (let end = text.indexOf("hunter2") + 1; end <= text.length; end += 1) {
        expect(redactConnectorText(text.slice(0, end))).not.toMatch(/value\\*"\s*:\s*\\*"(?!\[REDACTED\])./);
      }
    }
  });

  it("keeps values of ordinary names", () => {
    const text = JSON.stringify([{ name: "LOG_LEVEL", value: "debug" }, { name: "token_count", value: "12" }, { name: "route", value: "/health" }]);
    expect(redactConnectorText(text)).toBe(text);
  });
});

it.each([
  '\\"name\\":\\"A_TOKEN\\",\\"value\\":\\"' + "\\".repeat(60_000),
  '"name":"A_TOKEN","value":"' + "\\".repeat(60_000),
  '"name":"' + "A_TOKEN_".repeat(8_000),
])("stays fast on hostile name and value pairs (%#)", (text) => {
  const startedAt = performance.now();
  redactConnectorText(text);
  expect(performance.now() - startedAt).toBeLessThan(1_000);
});

describe("redactStoredEvidence", () => {
  const id = "01a2a127-746e-7ae3-81bf-168decaf19b4";
  it.each([
    [`/alerts?tab=sre-alerts&fingerprint=${"a1".repeat(32)}`, `sre_alert_events.id = ${id}`],
    [`/monitors/${id}?result=${id}`, `monitor_results.id = ${id}`],
    ["https://loki.example.com/loki/api/v1/query_range?query=%7Bapp%3D%22api%22%7D", `private_agent_jobs.id = ${id}; evidence.id = connector_ab12`],
  ])("keeps the link %s and its query as they are", (sourceUri, citationQuery) => {
    const stored = { title: "Checkout", sourceUri, citationQuery };
    expect(redactStoredEvidence(stored)).toEqual(stored);
  });
});

it.each([
  `key ${"sck_" + "live_"}fakefakefake`,
  "GET /api/heartbeat/fakefakefake",
  "https://discord.com/api/webhooks/1/fakefakefake",
  "Cookie: session=fakefakefake",
])("hides our own keys, webhook addresses and cookies: %s", (text) => {
  expect(redactConnectorText(text)).toMatch(/\[REDACTED/);
  expect(redactConnectorText(text)).not.toContain("fakefakefake");
});

it.each([
  { message: "Cookie: session=fakefakefake; theme=dark", status: 401 },
  { message: "posted to https://discord.com/api/webhooks/1/fakefakefake", status: 401 },
  { message: JSON.stringify({ url: "https://discord.com/api/webhooks/1/fakefakefake", path: "/api/heartbeat/fakefakefake" }), status: 401 },
  { message: 'Set-Cookie: session="fakefakefake"; Path=/', status: 401 },
])("keeps the rest of a JSON log line readable: %j", (line) => {
  const text = redactConnectorText(JSON.stringify(line));
  expect(text).not.toContain("fakefakefake");
  expect(JSON.parse(text)).toMatchObject({ status: 401 });
});

describe("cookie fields and line breaks inside JSON strings", () => {
  const nest = (value: unknown, depth: number): string =>
    depth === 0 ? JSON.stringify(value, null, 2) : JSON.stringify({ message: nest(value, depth - 1), status: 503 }, null, 2);
  const headers = {
    Cookie: "sid=fake-1",
    "Set-Cookie": ["sid=fake-2; Secure", 'q="fake-3]"; Path=/'],
    session_cookie: "fake-4",
    password: "fake-5",
    env: [{ name: "DB_PASSWORD", value: "fake-6" }],
    path: "/pay",
  };

  it.each([0, 1, 2, 3])("hides cookies and secrets in indented JSON, %s deep", (depth) => {
    const out = redactConnectorText(nest(depth > 1 ? { ...headers, env: [] } : headers, depth));
    expect(out).not.toMatch(/fake-/);
    expect(out).toContain("/pay");
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("hides every value of a cut-off cookie list", () => {
    expect(redactConnectorText('{"Set-Cookie":["sid=fake-1","sid=fake-2')).toBe('{"Set-Cookie":["[REDACTED]"]');
    expect(redactConnectorText('{"m":"{\\"Set-Cookie\\":[\\"sid=fake-1\\",\\"sid=fake-2')).toBe('{"m":"{\\"Set-Cookie\\":[\\"[REDACTED]\\"]');
  });

  it("keeps the lines after a cookie header, and hides one on a later line", () => {
    const line = JSON.stringify({ message: "GET /a\r\nCookie: sid=fake-1\r\nSet-Cookie: sid=fake-2\nPOST /pay 503", status: 503 });
    expect(JSON.parse(redactConnectorText(line))).toEqual({
      message: "GET /a\r\nCookie: [REDACTED]\r\nSet-Cookie: [REDACTED]\nPOST /pay 503",
      status: 503,
    });
  });

  it("hides the value of a cut-off field, and secrets that follow an escaped line break", () => {
    expect(redactConnectorText('{"Cookie":"sid=fake-1')).toBe('{"Cookie":"[REDACTED]"');
    const line = JSON.stringify({ message: "GET /\nAuthorization: Basic ZmFrZQ==\r\nstatus 503\n\tghp_fakefakefakefakefake01\nDB_PASSWORD=fake-2" });
    const out = redactConnectorText(line);
    expect(out).not.toMatch(/ZmFrZQ|fake/);
    expect(out).toContain("status 503");
  });

  it("leaves other cookie fields alone", () => {
    const plain = '{"cookie_count":"5","cookieConsent":"yes","Set-Cookie":[],"cookie":null}';
    expect(redactConnectorText(plain)).toBe(plain);
  });

  it.each([
    `Cookie: ${"\\".repeat(200_000)}`,
    '"cookie":['.repeat(20_000),
    '"cookie":["'.repeat(18_000),
    '\\"cookie\\":[\\"'.repeat(14_000),
    `\\"password\\"${"\\n".repeat(100_000)}`,
    `\\"cookie\\":[\\"a\\"${"\\n, ".repeat(50_000)}`,
    `"cookie":["${"\\".repeat(200_000)}`,
    `Cookie: ${'" '.repeat(100_000)}`,
  ])("stays linear on 200 KB of hostile text (%#)", (hostile) => {
    const start = Date.now();
    redactConnectorText(hostile);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("secrets in headers and quoted values", () => {
  it.each([
    'Cookie: a="x", b=fake-1',
    'cookie: prefs={"theme":"dark","n":1}; sid=fake-1',
    JSON.stringify({ m: 'GET /\nCookie: a="x", b=fake-1', status: 503 }),
    JSON.stringify({ m: 'Cookie: prefs={"theme":"dark","n":1}; sid=fake-1', status: 503 }),
    JSON.stringify({ m: JSON.stringify({ h: 'Cookie: a="x", b=fake-1' }), status: 503 }),
    `it's 5" Set-Cookie: sid="q"; t=fake-1`,
    'disk 5" full, Cookie: a="x", b=fake-1',
    JSON.stringify({ m: 'disk 5" full, Cookie: a="x", b=fake-1', status: 503 }),
    'DB_PASSWORD=",{fake-1}"',
    "dial postgres://app:fake-1",
    '{"m":"dial postgres://app:fake-1',
    JSON.stringify({ m: 'DB_PASSWORD=",{fake-1}"', status: 503 }),
    'disk 5" full, Cookie: prefs={"lang":"en"}; sid=fake-1',
    JSON.stringify({ m: 'disk 5" full, Cookie: prefs={"lang":"en"}; sid=fake-1', status: 503 }),
    "Authorization:\r\n Negotiate fake-1",
    '{"a":[{"m":"GET /\\nCookie: a=\\"x\\", b=fake-1',
    "Authorization:\n  Basic fake-1",
    JSON.stringify({ m: "Authorization:\r\n Token fake-1", status: 503 }),
    "Authorization: Token fake-1",
    'Authorization: Token token="x", nonce="fake-1"',
    "Authorization: fake-1",
    "Proxy-Authorization: Digest username=fake-1",
    JSON.stringify({ m: "Authorization: Token fake-1", status: 503 }),
    JSON.stringify({ log: 'DB_PASSWORD="fake-1"\nstart', status: 503 }),
    JSON.stringify({ log: '\npassword: "my fake-1"', status: 503 }),
    'DB_PASSWORD="fake-1',
    'DB_PASSWORD=",fake-1"',
    'dbPassword="}fake-1"',
    JSON.stringify({ log: 'DB_PASSWORD=", fake-1"', status: 503 }),
    "dbPassword='fake-1",
    `DB_PASSWORD="${"x".repeat(600)}fake-1"`,
    '{"AWS_SECRET_ACCESS_KEY":"fake-1","SecretAccessKey":"fake-1","private_key":"fake-1"}',
    '{"headers":{"Authorization":["Basic fake-1"],"X-Api-Key":["fake-1"]}}',
    "env:\n  - name: DB_PASSWORD\n    value: fake-1\n  - name: LOG",
    "{'password': 'fake-1'}",
    "PGPASSWORD=fake-1 psql",
    JSON.stringify({ a: JSON.stringify({ b: JSON.stringify([{ name: "DB_PASSWORD", value: 'fake-1 "x" fake-1' }]) }), status: 503 }),
  ])("hides %s", (text) => {
    const out = redactConnectorText(text);
    expect(out).not.toContain("fake-1");
    expect(redactConnectorText(out)).toBe(out);
    if (text.includes('"status":503')) expect(JSON.parse(out)).toMatchObject({ status: 503 });
  });

  it("keeps what is around them", () => {
    expect(redactConnectorText('curl -H "Cookie: a=fake-1" https://x.example/pay')).toBe('curl -H "Cookie: [REDACTED]" https://x.example/pay');
    expect(redactConnectorText("Authorization: Bearer fake-1 status 503")).toBe("Authorization: Bearer [REDACTED] status 503");
    expect(redactConnectorText('{"m":"Cookie: a=","status":503}')).toBe('{"m":"Cookie: [REDACTED]","status":503}');
    expect(redactConnectorText('["Cookie: a=",false, 1.0, 12345678901234567890]')).toBe('["Cookie: [REDACTED]",false, 1.0, 12345678901234567890]');
    for (const text of ["dial http://db.example:5432", '["token=",123]', '{"m":"Enter password:","status":500}', "authorization:\n  type: oauth\n  retries: 3", '{"m":"token=","x":"y"}', '[{"m":"token="}, {"x":1}]', JSON.stringify({ a: '{"m":"token=","x":"y"}' }), '{"primary_key":"id","issueKey":"PAY-1"}', "- name: LOG_LEVEL\n  value: debug"]) expect(redactConnectorText(text)).toBe(text);
  });

  it.each([
    "Cookie: ".repeat(8_000), "Authorization: ".repeat(4_000), 'token="'.repeat(9_000), 'token=\\"'.repeat(7_000), '\\'.repeat(60_000) + '"', "'password':'".repeat(5_000), "- name: a_token\n".repeat(4_000),
    `\\"name\\":\\"token\\",\\"value\\":\\"${"\\".repeat(65_000)}!`,
  ])("stays fast on hostile text (%#)", (text) => {
    const start = Date.now();
    redactConnectorText(text);
    expect(Date.now() - start).toBeLessThan(300);
  });
});

it("hides a password that is cut off before the end of the text", () => {
  for (const after of ["\nretry failed", "\r\nretry failed", " [TRUNCATED]", "… status=500", "... status=500", "\\nretry failed"]) {
    const out = redactConnectorText(`dial postgres://app:fake-1${after}`);
    expect(out).not.toContain("fake-1");
    expect(out).toContain("dial postgres://app:[REDACTED]");
    expect(out).toMatch(/failed$|TRUNCATED\]$|500$/);
  }
  expect(redactConnectorText("dial postgres://app:fake,1\nretry failed")).toBe("dial postgres://app:[REDACTED]\nretry failed");
  expect(redactConnectorText("dial postgres://app:fake-1\\nECONNREFUSED\\nretry failed")).toBe("dial postgres://app:[REDACTED]\\nECONNREFUSED\\nretry failed");
  for (const text of ["dial http://db:5432\nretry failed", "dial http://db:5432.\nretry failed", "dial http://db:5432:\nretry failed", "dial http://db:5432... retry", "dial http://db:5432\\nretry failed", "dial http://db:5432 [TRUNCATED]"]) expect(redactConnectorText(text)).toBe(text);
});

it("hides session headers listed as name and value", () => {
  const headers = [{ name: "Cookie", value: "sid=fake-1" }, { name: "set-cookie", value: "sid=fake-1" }, { name: "Authorization", value: "Basic ZmFrZS0x" }, { name: "Proxy-Authorization", value: "Digest fake-1" }, { name: "Accept", value: "text/html" }];
  const json = JSON.stringify(headers);
  for (const text of [json, JSON.stringify({ body: json }), JSON.stringify(json), `seen ${json}`, `seen ${JSON.stringify({ body: json })}`, "- name: Cookie\n  value: sid=fake-1\n- name: Accept\n  value: text/html"]) {
    const out = redactConnectorText(text);
    expect(out).not.toMatch(/fake-1|ZmFrZS0x/);
    expect(out).toContain("text/html");
  }
});

it("hides a listed value that comes before its name", () => {
  const json = JSON.stringify([{ value: 'sid="fake-1', name: "Cookie" }, { value: "text/html", name: "Accept" }]);
  for (const text of [json, JSON.stringify({ body: json }), JSON.stringify(json), JSON.stringify(JSON.stringify(json)), `seen ${json}`]) {
    const out = redactConnectorText(text);
    expect(out).not.toContain("fake-1");
    expect(out).toContain("text/html");
  }
});

it("hides YAML values that run over several lines", () => {
  expect(redactConnectorText("- name: Cookie\n  value: >-\n    sid=fake-1\n\n    b=fake-2\n- name: Accept\n  value: text/html")).toBe("- name: Cookie\n  value: [REDACTED]\n- name: Accept\n  value: text/html");
  expect(redactConnectorText("data:\n  db_password: |\n    fake-1\n    fake-2\n  host: db")).toBe("data:\n  db_password=[REDACTED]\n  host: db");
  expect(redactConnectorText("data:\n  password: |-\n  \n    fake-1\n  host: db")).toBe("data:\n  password=[REDACTED]\n  host: db");
  expect(redactConnectorText("- name: Cookie\n  value: |\n \n    fake-1\n- name: Accept")).toBe("- name: Cookie\n  value: [REDACTED]\n- name: Accept");
  for (const name of ["Cookie", "Authorization"]) expect(redactConnectorText(`headers:\n  ${name}: >-\n    sid=fake-1\n  Accept: text/html`)).toBe(`headers:\n  ${name}: [REDACTED]\n  Accept: text/html`);
  expect(redactConnectorText("description: |\n  password reset is slow\nhost: db")).toBe("description: |\n  password reset is slow\nhost: db");
});

it("hides the value after an auth scheme in name=value text", () => {
  for (const name of ["authorization", "Proxy-Authorization", "password", "token", "clientSecret"]) {
    for (const scheme of ["Basic", "Token", "Digest"]) {
      const out = redactConnectorText(`GET /a ${name}=${scheme} ZmFrZTpmYWtlLTE= status=500`);
      expect(out).toBe(`GET /a ${name}=[REDACTED] status=500`);
    }
  }
  expect(redactConnectorText("secret: Token ZmFrZTpmYWtlLTE=, retry")).toBe("secret=[REDACTED], retry");
  expect(redactConnectorText("authorization-mode=RBAC authorization failed")).toBe("authorization-mode=RBAC authorization failed");
});

it.each([
  "authorization=Basic YTpiYw==",
  "Authorization=Splunk YTpiYw",
  "dbPassword=basic YTpiYw==",
  "clientSecret: bearer YTpiYw",
])("hides a short value after its scheme: %s", (line) => {
  expect(redactConnectorText(`${line} status=503`)).toMatch(/\[REDACTED\] status=503$/);
  expect(redactConnectorText(line)).not.toContain("YTpiYw");
});

it("hides a value after its auth scheme however it is written, and keeps the field after it", () => {
  const names = ["Authorization=", "authorization = ", "DB_TOKEN=", "db_password: ", "clientSecret=", "apiKey: "];
  const schemes = ["Basic", "Bearer", "APIKEY", "Token", "bAsIc", "Splunk"];
  const values = [
    "YTpiYw", "YTpiYw==", "YWJjZA=", "YTpiYw/x+YTpiYw=", '"YTpiYw=="', "'YTpiYw=='", 'token="YTpiYw"', "token='YTpiYw'", "token=YTpiYw", 'token = "YTpiYw"', "token = YTpiYw",
    "'x\\'YTpiYw'", '"x\\"YTpiYw"', '\\"YTpiYw==\\"', '\\"x\\\\\\"YTpiYw\\"', 'token=\\"YTpiYw\\"',
  ];
  const wrong: string[] = [];
  for (const name of names) for (const scheme of schemes) for (const value of values) {
    for (const rest of [" status=503", ' status="503"', "", ". Retry failed", ", status=503", '"', "'", '\\"', "\\nHost: x", ")"]) {
      const out = redactConnectorText(`${name}${scheme} ${value}${rest}`);
      if (/YTpiYw|YWJjZA/.test(out) || (/^[ ,]/.test(rest) && !out.endsWith(rest))) wrong.push(`${name}${scheme} ${value}${rest} -> ${out}`);
    }
  }
  expect(wrong).toEqual([]);
});

it.each(["token=basic status=503", 'clientSecret=bAsIc status="503"', "token=basic retries=0"])("keeps the field after a value that is only a scheme's name: %s", (line) => {
  expect(redactConnectorText(line)).toBe(line.replace(/=(basic|bAsIc)/, "=[REDACTED]"));
});

it.each(['Authorization=token="YTpiYw"', 'Authorization=token = "YTpiYw"', "Authorization=token = YTpiYw"])("hides a named value without a scheme: %s", (line) => {
  expect(redactConnectorText(line)).not.toContain("YTpiYw");
});

it("hides a named Bearer value in a JSON log and the proof in a Digest header", () => {
  expect(redactConnectorText('{"message":"HTTP 401: invalid Bearer token=YTpiYw"}')).not.toContain("YTpiYw");
  const proof = "1234567890abcdef".repeat(2);
  expect(redactConnectorText(`headers={Authorization=Digest username="a", nonce="n", response="${proof}"}`)).not.toContain(proof);
});

it("stays fast on long text after a scheme", () => {
  const start = Date.now();
  for (const part of ["a", "=", '\\"', "\\", "' ", "token=basic "]) redactConnectorText(`Authorization=Basic ${part.repeat(50_000)}`);
  expect(Date.now() - start).toBeLessThan(5_000);
});
