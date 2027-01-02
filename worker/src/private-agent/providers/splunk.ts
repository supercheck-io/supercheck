// Shared with the Private Agent worker; see provider-core.ts.
import {
  asArray,
  boundedJson,
  clampInt,
  isRecord,
  providerHttpError,
  requireEndpoint,
  requestJson,
  logRowLimit,
  rowLimit,
  severityFromText,
  stringOf,
  summarizeFields,
  timeSeriesResult,
  toIso,
  PROVIDER_MAX_RESPONSE_BYTES,
  UNEXPECTED_ANSWER,
  bearerHeaders,
  type ProviderContext,
  type ProviderRecord,
  type ProviderResult,
  type ProviderSearchParams,
} from './provider-core';

const PROVIDER = 'Splunk';
const MAX_TIME_BUCKETS = 1000;
// Every export line holds at least one of these.
const EXPORT_KEYS = ['result', 'preview', 'messages', 'lastrow', 'offset'];

// Commands that write, notify, run code or reach outside the search index.
const BLOCKED_COMMANDS = [
  'delete',
  'outputlookup',
  'outputcsv',
  'outputtext',
  'collect',
  // Aliases of collect.
  'summaryindex',
  'sumindex',
  'stash',
  'mcollect',
  'meventcollect',
  'tscollect',
  'sendemail',
  'sendalert',
  'script',
  'run',
  'runshellscript',
  'dump',
  'rest',
  'dbxquery',
  // DB Connect writes rows to an external database or runs a lookup query against one.
  'dbxoutput',
  'dbxlookup',
  'curl',
  'webhook',
  'savedsearch',
  'map',
  'loadjob',
  'inputcsv',
  'fit',
  'deletemodel',
  'outputrss',
  'external',
  'externalsearch',
];
// Only commands after a pipe can run; "[ | delete ]" subsearches are covered
// because the pipe is still present.
const BLOCKED_COMMAND_PATTERN = new RegExp(
  `\\|\\s*(?:${BLOCKED_COMMANDS.join('|')})\\b|\\bfrom\\s+savedsearch\\s*:`,
  'i',
);
const STATS_PATTERN =
  /(?:^|\|)\s*(?:stats|timechart|chart|top|rare|tstats|eventstats|streamstats)\b/i;

export function assertReadOnlySpl(query: string) {
  const trimmed = query.trim();
  if (!trimmed) throw new Error('Splunk search is empty');
  if (trimmed.includes('`')) {
    throw new Error('Splunk searches cannot use macros or backtick comments');
  }
  const blocked = BLOCKED_COMMAND_PATTERN.exec(trimmed);
  if (blocked) {
    const command = blocked[0].replace(/^\|\s*/, '').toLowerCase();
    throw new Error(
      `Splunk command "${command}" is not allowed: integrations are read-only and cannot write, notify, run scripts or fan out searches`,
    );
  }
}

export function splStatisticsError(query: string) {
  return STATS_PATTERN.test(query)
    ? null
    : 'Splunk statistics must aggregate with stats, timechart, chart or top, for example "... | stats count by sourcetype".';
}

// earliest/latest inside the search would widen the window set on the job.
const STRIP_TIME_MODIFIER =
  /\b(?:earliest|latest)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s)\]|]+)/gi;
// Older modifiers do the same. Only literal values: an eval may use the same name for a field.
const STRIP_LEGACY_TIME_MODIFIER =
  /\b(?:(?:start|end)?(?:days|hours|minutes|months)ago|searchtimespan(?:days|hours|minutes|months)|(?:start|end)timeu?)\s*=\s*(?:"\d[^"]*"|\d[^\s)\]|]*)/gi;

// Quoted text and the fields of an eval or where are no time modifiers.
const KEEP = '"[^"]*"|\\|\\s*(?:eval|where)\\b(?:"[^"]*"|[^"|])*';

function stripTimeModifiers(query: string) {
  // An escape or a single quote changes where a quote ends, and a subsearch can hand its text and fields to the outer
  // search as modifiers: with any of these, strip everywhere.
  let stripped = query;
  let previous: string;
  // Again until nothing changes: removing one modifier can join the parts of another.
  do {
    previous = stripped;
    for (const modifier of [STRIP_TIME_MODIFIER, STRIP_LEGACY_TIME_MODIFIER]) {
      // Each time: a removed value can hold a quote, which moves the others.
      const keep =
        stripped.includes('\\') || /['[]/.test(stripped.replace(/"[^"]*"/g, ''))
          ? ''
          : `${KEEP}|`;
      stripped = stripped.replace(
        new RegExp(keep + modifier.source, 'gi'),
        (part) => (/^["|]/.test(part) ? part : ' '),
      );
    }
  } while (stripped !== previous);
  return stripped;
}

export function prepareSpl(query: string) {
  assertReadOnlySpl(query);
  const stripped = stripTimeModifiers(query).replace(/\s+/g, ' ').trim();
  const spl = /^(?:search\b|\|)/i.test(stripped)
    ? stripped
    : `search ${stripped}`;
  // Again: removing a modifier can put a blocked command right after its pipe.
  assertReadOnlySpl(spl);
  return spl;
}

function exportUrl(ctx: ProviderContext) {
  return `${requireEndpoint(ctx, PROVIDER)}/services/search/jobs/export`;
}

export async function validateSplunk(ctx: ProviderContext) {
  const endpoint = requireEndpoint(ctx, PROVIDER);
  if (!bearerHeaders(ctx.credential).Authorization) {
    throw new Error(
      'invalid credentials: Splunk requires an authentication token',
    );
  }
  await requestJson(ctx, PROVIDER, {
    url: `${endpoint}/services/authentication/current-context?output_mode=json`,
    method: 'GET',
    headers: bearerHeaders(ctx.credential),
    timeoutMs: 10_000,
    maxBytes: PROVIDER_MAX_RESPONSE_BYTES,
    target: 'endpoint',
  });
}

/** What Splunk adds to each row of a timechart. Other names with "_" are series, for example of count by index. */
const CHART_FIELDS = new Set(['_time', '_span', '_spandays']);

export async function searchSplunk(
  ctx: ProviderContext,
  params: ProviderSearchParams,
): Promise<ProviderResult> {
  if (!bearerHeaders(ctx.credential).Authorization) {
    throw new Error(
      'invalid credentials: Splunk requires an authentication token',
    );
  }
  const search = prepareSpl(params.query);
  // A timechart is summarized per column below, so it needs all its time buckets, not the first few.
  const timechart = /\|\s*timechart\b/i.test(search);
  const limit = timechart ? MAX_TIME_BUCKETS : logRowLimit(params);
  const body = new URLSearchParams({
    search: `${search} | head ${limit + 1}`,
    earliest_time: String(Math.floor(params.timeWindow.start.getTime() / 1000)),
    latest_time: String(Math.ceil(params.timeWindow.end.getTime() / 1000)),
    output_mode: 'json',
    count: String(limit + 1),
    max_count: String(limit + 1),
    max_time: String(clampInt(params.maxSeconds - 1, 1, 60)),
  }).toString();

  const response = await postExport(ctx, body, params);
  if (response.status < 200 || response.status >= 300) {
    throw providerHttpError(PROVIDER, response.status, response.text);
  }

  const rows: Record<string, unknown>[] = [];
  const lines = response.text.split('\n');
  // A body cut at the byte budget ends mid-line; never parse the partial tail.
  if (response.truncated) lines.pop();
  let readable = 0;
  let skipped = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (!isRecord(parsed) || !EXPORT_KEYS.some((key) => key in parsed)) {
      skipped += 1;
      continue;
    }
    readable += 1;
    if (Array.isArray(parsed.messages)) {
      const fatal = asArray(parsed.messages).find(
        (message) =>
          isRecord(message) &&
          (message.type === 'FATAL' || message.type === 'ERROR'),
      );
      if (isRecord(fatal)) {
        throw new Error(
          `Splunk rejected the search: ${stringOf(fatal.text, 240) ?? 'unknown error'}`,
        );
      }
    }
    if (isRecord(parsed.result) && parsed.preview !== true) {
      rows.push(parsed.result);
    }
  }
  if (skipped && !readable) throw new Error(UNEXPECTED_ANSWER);
  const partial = skipped > 0 || response.truncated;

  const endpoint = requireEndpoint(ctx, PROVIDER);
  const sourceUri = `${endpoint}/services/search/jobs/export?search=${encodeURIComponent(search.slice(0, 200))}`;
  const buckets = rows.map((row) => ({
    at: Date.parse(stringOf(row._time) ?? ''),
    labels: {},
    values: Object.entries(row)
      .filter(([name, value]) => !CHART_FIELDS.has(name) && value !== '')
      .map(([name, value]): [string, number] => [name, Number(value)]),
  }));
  // One row per time and numbers only; a long table or text values would be merged or lost as series.
  if (
    timechart &&
    rows.length > 0 &&
    new Set(buckets.map(({ at }) => at)).size === rows.length &&
    buckets.every(
      ({ at, values }) =>
        !Number.isNaN(at) && values.every(([, value]) => !Number.isNaN(value)),
    )
  ) {
    const series = timeSeriesResult('Splunk', buckets, rowLimit(params), {
      tags: ['splunk'],
      sourceUri,
    });
    return {
      records: series.records,
      truncated: series.truncated || rows.length > limit || partial,
    };
  }
  const shown = timechart ? logRowLimit(params) : limit;
  const records = rows.slice(0, shown).map((row): ProviderRecord => {
    const raw = stringOf(row._raw, 4000);
    const title = (raw ?? summarizeFields(row, 6, 60)) || 'Splunk result';
    return {
      title: `Splunk ${raw ? 'log' : 'result'}: ${title}`,
      summary: raw
        ? [row.index, row.source, row.sourcetype, row.host]
            .map((value) => stringOf(value, 80))
            .filter(Boolean)
            .join(' · ') || 'Splunk event'
        : summarizeFields(row),
      rawContent: raw ?? boundedJson(row),
      evidenceType: raw ? 'log' : 'metric',
      observedAt: toIso(row._time, params.timeWindow.end),
      severity: severityFromText(raw),
      tags: [
        'splunk',
        ...['index', 'sourcetype', 'host']
          .map((key) => {
            const value = stringOf(row[key], 80);
            return value ? `${key}:${value}` : null;
          })
          .filter((tag): tag is string => Boolean(tag)),
      ],
      sourceUri,
      hashInput: row,
    };
  });
  return {
    records,
    truncated: rows.length > records.length || partial,
  };
}

function postExport(
  ctx: ProviderContext,
  body: string,
  params: ProviderSearchParams,
) {
  return ctx.http({
    url: exportUrl(ctx),
    method: 'POST',
    headers: bearerHeaders(ctx.credential, {
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body,
    timeoutMs: params.maxSeconds * 1000,
    // Streaming export: stop reading at the byte budget and keep the lines received.
    maxBytes: Math.min(
      Math.max(params.maxBytes * 2, 64 * 1024),
      PROVIDER_MAX_RESPONSE_BYTES,
    ),
    target: 'endpoint',
  });
}
