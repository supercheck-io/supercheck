// Shared with the Private Agent worker; see provider-core.ts.
import {
  asArray,
  boundedJson,
  clampInt,
  credentialText,
  isRecord,
  requestJson,
  logRowLimit,
  rowLimit,
  severityFromText,
  stringOf,
  summarizeFields,
  timeSeriesResult,
  PROVIDER_MAX_RESPONSE_BYTES,
  type ProviderContext,
  type ProviderEvidenceType,
  type ProviderRecord,
  type ProviderResult,
  type ProviderSearchParams,
} from './provider-core';

const PROVIDER = 'New Relic';
const ACCOUNT_ID_PATTERN = /^\d{1,12}$/;
const AGGREGATION_PATTERN =
  /\b(?:count|uniqueCount|average|sum|min|max|percentile|rate|median|stddev|latest|filter|histogram|apdex|funnel)\s*\(/i;
const STRIP_TIME_CLAUSE =
  /\b(?:since|until)\b\s+(?:'[^']*'|"[^"]*"|\d+(?:\.\d+)?\s+[a-z]+\s+ago|\d+|[a-z]+(?:\s+ago)?)/gi;

export function newRelicGraphqlUrl(credential: ProviderContext['credential']) {
  const region = credentialText(credential, ['region'])?.trim().toLowerCase();
  if (region === 'eu') return 'https://api.eu.newrelic.com/graphql';
  if (!region || region === 'us') return 'https://api.newrelic.com/graphql';
  throw new Error('invalid credentials: New Relic region must be us or eu');
}

function nerdGraphAccess(ctx: ProviderContext) {
  const apiKey = credentialText(ctx.credential, ['apiKey', 'secret']);
  const accountId = credentialText(ctx.credential, ['accountId']);
  if (!apiKey)
    throw new Error('invalid credentials: New Relic requires a User API key');
  if (!accountId || !ACCOUNT_ID_PATTERN.test(accountId))
    throw new Error(
      'invalid credentials: New Relic requires a numeric account ID',
    );
  return { apiKey, accountId: Number(accountId) };
}

/** Read-only and window checks that do not depend on the time window itself. */
export function assertReadOnlyNrql(query: string) {
  const trimmed = query.trim();
  if (!trimmed) throw new Error('NRQL query is empty');
  if (!/^(?:select|from|show)\b/i.test(trimmed)) {
    throw new Error(
      'New Relic queries must be NRQL starting with SELECT, FROM or SHOW',
    );
  }
  if (trimmed.includes(';')) {
    throw new Error('NRQL queries must be a single statement without ";"');
  }
  // A trailing comment would swallow the LIMIT and SINCE/UNTIL that prepareNrql appends.
  // Checked with and without backslash escapes, so an escaped quote cannot hide one.
  if (
    [
      /'[^']*'|"[^"]*"|`[^`]*`/g,
      /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`]*`/g,
    ].some((quoted) => /--|\/\/|\/\*/.test(trimmed.replace(quoted, "''")))
  ) {
    throw new Error('NRQL queries cannot contain comments');
  }
  if (/\bcompare\s+with\b/i.test(trimmed)) {
    throw new Error(
      'COMPARE WITH reads outside the investigation time window; run a second windowed query instead',
    );
  }
}

export function nrqlStatisticsError(query: string) {
  return AGGREGATION_PATTERN.test(query)
    ? null
    : 'New Relic statistics must use an NRQL aggregation such as count(*), average(duration) or percentile(duration, 95).';
}

function nrqlTimestamp(date: Date) {
  return `'${date.toISOString().replace(/\.\d{3}Z$/, '+0000')}'`;
}

export function prepareNrql(
  query: string,
  window: { start: Date; end: Date },
  limit: number,
) {
  assertReadOnlyNrql(query);
  // Hide quoted literals (except SINCE/UNTIL timestamps) so stripping and the
  // LIMIT check never edit or match text inside a filter value.
  const literals: string[] = [];
  const masked = query.replace(
    /(\b(?:since|until)\s+)?('[^']*'|"[^"]*")/gi,
    (match: string, clause?: string) => {
      if (clause) return match;
      literals.push(match);
      return `__lit${literals.length - 1}__`;
    },
  );
  const stripped = masked
    .replace(STRIP_TIME_CLAUSE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const hasLimit = /\blimit\s+(?:\d+|max)\b/i.test(stripped);
  const restored = stripped.replace(
    /__lit(\d+)__/g,
    (_match, index: string) => literals[Number(index)] ?? '',
  );
  return [
    restored,
    hasLimit ? null : `LIMIT ${limit}`,
    `SINCE ${nrqlTimestamp(window.start)} UNTIL ${nrqlTimestamp(window.end)}`,
  ]
    .filter(Boolean)
    .join(' ');
}

async function graphql(
  ctx: ProviderContext,
  apiKey: string,
  body: unknown,
  timeoutMs: number,
) {
  const payload = await requestJson(ctx, PROVIDER, {
    url: newRelicGraphqlUrl(ctx.credential),
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'API-Key': apiKey,
    },
    body: JSON.stringify(body),
    timeoutMs,
    maxBytes: PROVIDER_MAX_RESPONSE_BYTES,
    target: 'vendor',
  });
  const errors = isRecord(payload) ? asArray(payload.errors) : [];
  if (errors.length) {
    const first = errors[0];
    const message = isRecord(first) ? stringOf(first.message, 240) : null;
    if (
      /not authorized|unauthor|forbidden|invalid api key/i.test(message ?? '')
    ) {
      throw new Error(
        'credentials rejected with HTTP 401: New Relic denied access. Check the User API key and account ID',
      );
    }
    throw new Error(
      `New Relic rejected the query: ${message ?? 'unknown error'}`,
    );
  }
  return payload;
}

export async function validateNewRelic(ctx: ProviderContext) {
  const { apiKey, accountId } = nerdGraphAccess(ctx);
  const payload = await graphql(
    ctx,
    apiKey,
    { query: `{ actor { account(id: ${accountId}) { name } } }` },
    10_000,
  );
  const account =
    isRecord(payload) &&
    isRecord(payload.data) &&
    isRecord(payload.data.actor) &&
    payload.data.actor.account;
  if (!isRecord(account)) {
    throw new Error(
      'invalid credentials: the User API key cannot read the configured New Relic account',
    );
  }
}

function recordType(query: string): ProviderEvidenceType {
  // A quoted value or name can hold these words too.
  const nrql = query.replace(
    /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`/g,
    "''",
  );
  // First: an aggregation over Log or Span returns numbers, not log lines or traces.
  if (AGGREGATION_PATTERN.test(nrql) || /\b(?:facet|timeseries)\b/i.test(nrql))
    return 'metric';
  if (/\bfrom\s+log\b/i.test(nrql)) return 'log';
  if (/\bfrom\s+(?:span|distributedtracing)\b/i.test(nrql)) return 'trace';
  return 'event';
}

/** One TIMESERIES bucket: text fields are its facet, numbers (also inside a percentile or histogram) its values. */
function timeBucket({
  beginTimeSeconds,
  endTimeSeconds: _end,
  ...fields
}: Record<string, unknown>) {
  const labels: Record<string, unknown> = {};
  const values: Array<[string, number]> = [];
  for (const [name, value] of Object.entries(fields)) {
    if (name === 'facet' && typeof value === 'number') labels[name] = value;
    else if (typeof value === 'number') values.push([name, value]);
    else if (isRecord(value))
      for (const [part, inner] of Object.entries(value))
        if (typeof inner === 'number') values.push([`${name}.${part}`, inner]);
    if (typeof value === 'string') labels[name] = value;
    if (Array.isArray(value)) labels[name] = value.join(' / ');
  }
  return { at: Number(beginTimeSeconds) * 1000, labels, values };
}

/** A text result such as latest(appVersion): neither a number to summarize nor the facet that names the series. */
function hasTextResult(row: Record<string, unknown>) {
  const facets = [row.facet].flat();
  return Object.entries(row).some(
    ([name, value]) =>
      name !== 'facet' && typeof value === 'string' && !facets.includes(value),
  );
}

export async function searchNewRelic(
  ctx: ProviderContext,
  params: ProviderSearchParams,
): Promise<ProviderResult> {
  const { apiKey, accountId } = nerdGraphAccess(ctx);
  const limit =
    recordType(params.query) === 'log' ? logRowLimit(params) : rowLimit(params);
  // One more than kept, so a cut result is known to be cut.
  const nrql = prepareNrql(params.query, params.timeWindow, limit + 1);
  const timeoutSeconds = clampInt(params.maxSeconds, 1, 30);
  const payload = await graphql(
    ctx,
    apiKey,
    {
      query: `query($nrql: Nrql!) { actor { account(id: ${accountId}) { nrql(query: $nrql, timeout: ${timeoutSeconds}) { results } } } }`,
      variables: { nrql },
    },
    timeoutSeconds * 1000,
  );
  const account =
    isRecord(payload) &&
    isRecord(payload.data) &&
    isRecord(payload.data.actor) &&
    payload.data.actor.account;
  const results =
    isRecord(account) && isRecord(account.nrql) && account.nrql.results;
  // An empty list is a real "no rows"; a missing one is not.
  if (!Array.isArray(results))
    throw new Error('New Relic returned no result for this query and account');

  const type = recordType(nrql);
  const host =
    new URL(newRelicGraphqlUrl(ctx.credential)).hostname ===
    'api.eu.newrelic.com'
      ? 'one.eu.newrelic.com'
      : 'one.newrelic.com';
  const rows = results.filter(isRecord);
  const bucketStarts = new Set(rows.map((row) => row.beginTimeSeconds));
  const buckets = rows.map(timeBucket);
  if (
    type === 'metric' &&
    !bucketStarts.has(undefined) &&
    bucketStarts.size > 1 &&
    !rows.some(hasTextResult) &&
    buckets.some(({ values }) => values.length > 0)
  )
    return timeSeriesResult('New Relic', buckets, limit, {
      tags: ['newrelic', 'nrql', `account:${accountId}`],
      sourceUri: `https://${host}/nrql?account=${accountId}&query=${encodeURIComponent(nrql.slice(0, 200))}`,
    });
  const records = rows.slice(0, limit).map((row): ProviderRecord => {
    const message = stringOf(row.message ?? row.error ?? row.name, 160);
    const timestamp =
      typeof row.timestamp === 'number'
        ? new Date(row.timestamp)
        : typeof row.beginTimeSeconds === 'number'
          ? new Date(row.beginTimeSeconds * 1000)
          : params.timeWindow.end;
    const summary = summarizeFields(row);
    return {
      title:
        `New Relic ${type === 'log' ? 'log' : 'result'}: ${message ?? (summary || 'row')}`.slice(
          0,
          200,
        ),
      summary: summary || 'NRQL result row',
      rawContent: boundedJson(row),
      evidenceType: type,
      observedAt: timestamp.toISOString(),
      severity: severityFromText(
        stringOf(row.level ?? row['log.level'] ?? row.message, 200),
      ),
      tags: ['newrelic', 'nrql', `account:${accountId}`],
      sourceUri: `https://${host}/nrql?account=${accountId}&query=${encodeURIComponent(nrql.slice(0, 200))}`,
      hashInput: row,
    };
  });
  return { records, truncated: results.length > records.length };
}
