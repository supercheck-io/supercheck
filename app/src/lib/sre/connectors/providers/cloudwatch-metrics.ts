// Shared with the Private Agent worker; see provider-core.ts.
import { clampInt } from './provider-core';

// GetMetricData returns the newest points first and pages after MaxDatapoints. The widest
// search (30 days at one point a minute) is 43,200 points, which fits in these pages.
const PAGE_DATAPOINTS = 10_000;
const MAX_PAGES = 5;
const MIN_PAGE_MS = 1000;

export type CloudWatchXml = {
  text: (xml: string, tag: string) => string;
  blocks: (xml: string, tag: string) => string[];
};

export type CloudWatchSeries = {
  label: string;
  statusCode: string;
  /** Newest first, as CloudWatch returns them. */
  values: string[];
  timestamps: string[];
};

/**
 * Reads every page of a GetMetricData request within `budgetMs`. `incomplete` means data points may be
 * missing. A failure after the first page keeps what was already read.
 */
export async function readCloudWatchMetricData(input: {
  request: (
    parameters: Record<string, string>,
    timeoutMs: number,
  ) => Promise<string>;
  parameters: Record<string, string>;
  budgetMs: number;
  xml: CloudWatchXml;
}): Promise<{ series: CloudWatchSeries[]; incomplete: boolean }> {
  const { request, parameters, budgetMs, xml } = input;
  const deadline = Date.now() + budgetMs;
  const byId = new Map<string, CloudWatchSeries>();
  let nextToken = '';

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const remainingMs = deadline - Date.now();
    if (page > 0 && remainingMs < MIN_PAGE_MS) break;
    let body: string;
    try {
      body = await request(
        {
          ...parameters,
          MaxDatapoints: String(PAGE_DATAPOINTS),
          ...(nextToken ? { NextToken: nextToken } : {}),
        },
        clampInt(remainingMs, 1, budgetMs),
      );
    } catch (error) {
      if (page === 0) throw error;
      break;
    }
    const container = xml.blocks(body, 'MetricDataResults')[0] ?? '';
    for (const result of xml.blocks(container, 'member')) {
      const label = xml.text(result, 'Label');
      const id = xml.text(result, 'Id') || label;
      const members = (tag: string) =>
        xml
          .blocks(xml.blocks(result, tag)[0] ?? '', 'member')
          .map((value) => value.trim());
      const known = byId.get(id) ?? {
        label,
        statusCode: '',
        values: [],
        timestamps: [],
      };
      known.values = known.values.concat(members('Values'));
      known.timestamps = known.timestamps.concat(members('Timestamps'));
      known.statusCode = xml.text(result, 'StatusCode') || known.statusCode;
      byId.set(id, known);
    }
    nextToken = xml.text(body, 'NextToken');
    if (!nextToken) break;
  }

  const series = [...byId.values()];
  // PartialData, InternalError and Forbidden all mean the last page was not the whole answer.
  const incomplete =
    Boolean(nextToken) ||
    series.some(
      ({ statusCode }) => statusCode !== '' && statusCode !== 'Complete',
    );
  return { series, incomplete };
}

/** Statistics over every data point read, so a short spike shows even when the values are cut. */
export function cloudWatchStats(series: CloudWatchSeries) {
  let min: number | null = null;
  let max: number | null = null;
  let maxAt: string | null = null;
  let sum = 0;
  let count = 0;
  for (const [index, raw] of series.values.entries()) {
    const value = Number(raw);
    if (raw === '' || !Number.isFinite(value)) continue;
    count += 1;
    sum += value;
    if (min === null || value < min) min = value;
    if (max === null || value > max) {
      max = value;
      maxAt = series.timestamps[index] ?? null;
    }
  }
  return { points: count, min, max, maxAt, avg: count ? sum / count : null };
}

/** The summary parts that describe the data points: count, latest and, with several points, the range. */
export function cloudWatchSummary(
  series: CloudWatchSeries,
  incomplete: boolean,
): string[] {
  const { values } = series;
  const stats = cloudWatchStats(series);
  const round = (value: number | null) =>
    value === null ? 'n/a' : String(Number(value.toPrecision(6)));
  return [
    `${values.length} datapoint${values.length === 1 ? '' : 's'}`,
    ...(values[0] ? [`latest ${values[0]}`] : []),
    ...(stats.points > 1
      ? [
          `min ${round(stats.min)}`,
          `max ${round(stats.max)}${stats.maxAt ? ` at ${stats.maxAt}` : ''}`,
          `avg ${round(stats.avg)}`,
        ]
      : []),
    ...(incomplete
      ? ['incomplete: CloudWatch did not return every datapoint in the window']
      : []),
  ];
}
