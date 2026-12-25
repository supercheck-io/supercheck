import Link from "next/link";
import { useRef, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  Brush,
  CartesianGrid,
  Line,
  LineChart,
  XAxis,
  YAxis,
} from "recharts";

import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { evidenceSourceLabel } from "@/components/sre/connectors/connector-catalog";
import { EvidenceDetailsDialog } from "@/components/sre/incidents/evidence-details-dialog";
import { CITATION_ID_SOURCE, type SreChatCitation } from "@/lib/sre/chat-citations";
import { cn } from "@/lib/utils";
import { SRE_CHART_LIMITS } from "@/sre/lib/chart-contract";

const CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
];

// Windowed plain text is only for pathological output; ordinary long replies keep markdown.
const LARGE_OUTPUT_LINE_THRESHOLD = 2000;
const LARGE_OUTPUT_LINE_HEIGHT = 20;

type ParsedSreChart = {
  title?: string;
  description?: string;
  type: "area" | "bar" | "line";
  data: Array<Record<string, string | number | null>>;
  series: Array<{ key: string; label: string }>;
  sources: Array<{
    label: string;
    type?: string;
    query?: string;
    evidenceIds: string[];
  }>;
};

function safeChartText(value: unknown, maxLength: number) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

// In-app detail pages Copilot may link to: fixed paths with a UUID only, so a model cannot build any other target.
const APP_LINK = /^\/(monitors|playground|runs|jobs|incidents|status-pages|services|requirements)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isWebUrl(value: string | undefined): value is string {
  if (!value || !/^https?:\/\//i.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** The host a link label claims, if it reads as a URL or bare host ("docs.example.com/x"). */
function labelHost(label: string | undefined) {
  const text = (label ?? "").trim();
  if (!/^(https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(\/\S*)?$/i.test(text)) return null;
  try {
    return new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`).host.toLowerCase();
  } catch {
    return null;
  }
}

const CITE_ID = `(?:${CITATION_ID_SOURCE})`;
const CITE_LIST = `\`?${CITE_ID}\`?(?:\\s*(?:,\\s*and|,|and)\\s*\`?${CITE_ID}\`?)*`;
// "(evidence: `a`, `b`)", "Evidence: a and b" and "evidence `a`" all become one marker.
const CITE_PHRASE = new RegExp(String.raw`\s*\((?:evidence|sources?)(?: ids?)?:?\s*(${CITE_LIST})\)|\b(?:evidence|sources?)(?: ids?)?:?\s*(${CITE_LIST})`, "gi");
// The lookbehind skips ids already inside a marker.
const CITE_ALONE = new RegExp(String.raw`(?<![\w:,])\`?(${CITE_ID})\`?`, "gi");
const CITE_MARKER = /^\[\[cite:([^\]]+)\]\]$/;

type CitationContext = {
  byId: Map<string, SreChatCitation>;
  /** Footnote numbers in order of first mention. */
  order: string[];
};

function isCitable(id: string, context: CitationContext) {
  return id.toLowerCase().startsWith("connector_") || context.byId.has(id.toLowerCase());
}

// Code spans that are not a lone id, and markdown links, are left untouched so their text and hrefs stay intact.
const PROTECTED = /`[^`]+`|\[[^\]]+\]\([^)\s]*\)/g;
const LONE_ID = new RegExp(`^\`${CITE_ID}\`$`, "i");

/** Rewrites cited evidence ids as `[[cite:id,id]]` markers. Only live connector ids and ids this reply's citations name count. */
function markCitations(text: string, context: CitationContext) {
  const kept: string[] = [];
  const shielded = text.replace(PROTECTED, (match) => {
    if (LONE_ID.test(match)) return match;
    kept.push(match);
    return `\u0000${kept.length - 1}\u0000`;
  });
  return shielded
    .replace(CITE_PHRASE, (match, inParens: string | undefined, plain: string | undefined) => {
      const ids = (inParens ?? plain ?? "").match(new RegExp(CITE_ID, "gi")) ?? [];
      // A list with any uncited id stays as written; the standalone pass still marks its citable ids.
      return ids.length && ids.every((id) => isCitable(id, context))
        ? `${inParens ? " " : ""}[[cite:${ids.map((id) => id.toLowerCase()).join(",")}]]`
        : match;
    })
    .replace(CITE_ALONE, (match, id: string) => (isCitable(id, context) ? `[[cite:${id.toLowerCase()}]]` : match))
    .replace(/\u0000(\d+)\u0000/g, (_match, index: string) => kept[Number(index)] ?? "");
}

function citationNumber(id: string, context: CitationContext) {
  let index = context.order.indexOf(id);
  if (index === -1) index = context.order.push(id) - 1;
  return index + 1;
}

function CitationLabel({ citation }: { citation: SreChatCitation | undefined }) {
  return citation ? <>{evidenceSourceLabel(citation.sourceType)}</> : <>Live result, not saved</>;
}

/** The "[1] Loki · title" list under a reply. Saved evidence opens its details; an unsaved live result cannot. */
function CitationFootnotes({ context }: { context: CitationContext }) {
  if (context.order.length === 0) return null;
  return (
    <ol aria-label="Sources" className="mt-1 space-y-1 border-t pt-2 text-xs text-muted-foreground">
      {context.order.map((id, index) => {
        const citation = context.byId.get(id);
        const body = (
          <>
            <span className="shrink-0 tabular-nums">[{index + 1}]</span>
            <span className="shrink-0 font-medium text-foreground"><CitationLabel citation={citation} /></span>
            {citation && <span className="min-w-0 truncate">· {citation.title}</span>}
          </>
        );
        return (
          <li key={id} className="flex min-w-0">
            {citation ? (
              <EvidenceDetailsDialog item={citation}>
                <button type="button" className="flex min-w-0 gap-1.5 text-left hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {body}
                </button>
              </EvidenceDetailsDialog>
            ) : (
              <span className="flex min-w-0 gap-1.5">{body}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function renderCitationMarker(ids: string[], context: CitationContext, key: string) {
  return (
    <sup key={key} className="ml-0.5 inline-flex gap-0.5 text-[0.75em] font-medium leading-none">
      {ids.map((id) => {
        const number = citationNumber(id, context);
        const citation = context.byId.get(id);
        const label = `Citation ${number}: ${citation ? `${evidenceSourceLabel(citation.sourceType)}, ${citation.title}` : "live result, not saved"}`;
        return citation ? (
          <EvidenceDetailsDialog key={id} item={citation}>
            <button type="button" aria-label={label} className="inline-flex h-5 min-w-5 items-center justify-center rounded-sm text-ai hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              [{number}]
            </button>
          </EvidenceDetailsDialog>
        ) : (
          // aria-label is ignored on a plain span, so the meaning goes in screen-reader text.
          <span key={id} title="Live result, not saved" className="inline-flex h-5 min-w-5 items-center justify-center text-muted-foreground">
            <span aria-hidden="true">[{number}]</span>
            <span className="sr-only">{label}</span>
          </span>
        );
      })}
    </sup>
  );
}

// Markdown backslash escapes (briefs escape evidence text) hide the character from the parser, then show it literally.
const hideEscapes = (s: string) =>
  s.replace(/\\([\\`*_[\]()<>#!|~])/g, (_, c: string) => String.fromCharCode(0xe000 + c.charCodeAt(0)));
const showEscapes = (s: string) => s.replace(/[\ue000-\ue07f]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xe000));
// Code spans and link targets keep their backslashes, as in CommonMark.
const keepEscapes = (s: string) => s.replace(/[\ue000-\ue07f]/g, (c) => "\\" + String.fromCharCode(c.charCodeAt(0) - 0xe000));

function renderInlineMarkdown(source: string, citations?: CitationContext) {
  const nodes: ReactNode[] = [];
  const text = citations ? markCitations(hideEscapes(source), citations) : hideEscapes(source);
  const pattern = /(\[\[cite:[^\]]+\]\]|\*\*[^*]+\*\*|(?<![\w*])\*(?![\s*])[^*]*[^\s*]\*(?![\w*])|`[^`]+`|\[[^\]]+\]\([^)\s]*\))/g;
  const parts = text.split(pattern);

  parts.forEach((part, index) => {
    if (!part) return;

    const marker = citations ? CITE_MARKER.exec(part) : null;
    if (marker && citations) {
      nodes.push(renderCitationMarker(marker[1]!.split(","), citations, `${part}-${index}`));
      return;
    }

    if (part.startsWith("**") && part.endsWith("**")) {
      // Bold text can hold a citation marker; render it inside the bold span.
      const inner = part.slice(2, -2);
      nodes.push(<strong key={`${part}-${index}`}>{citations ? renderInlineMarkdown(inner, citations) : showEscapes(inner)}</strong>);
      return;
    }

    // Only what the pattern matched (the odd parts): a cron expression also starts and ends with an asterisk.
    if (index % 2 === 1 && part.startsWith("*") && part.endsWith("*")) {
      const inner = part.slice(1, -1);
      nodes.push(<em key={`${part}-${index}`}>{citations ? renderInlineMarkdown(inner, citations) : showEscapes(inner)}</em>);
      return;
    }

    if (part.startsWith("`") && part.endsWith("`")) {
      nodes.push(
        <code
          key={`${part}-${index}`}
          className="rounded bg-muted px-1 py-0.5 font-mono text-[0.92em]"
        >
          {keepEscapes(part.slice(1, -1))}
        </code>,
      );
      return;
    }

    const link = /^\[([^\]]+)\]\(([^)\s]*)\)$/.exec(part);
    if (link) {
      const [, rawLabel, rawHref] = link;
      const href = showEscapes(rawHref);
      const label = showEscapes(rawLabel);
      // Models emit placeholder targets like "(#)"; only real web links become anchors.
      nodes.push(
        APP_LINK.test(href) ? (
          <Link key={`${part}-${index}`} href={href} className="underline underline-offset-4 hover:text-foreground">
            {label}
          </Link>
        ) : isWebUrl(href) ? (
          <a
            key={`${part}-${index}`}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-4 hover:text-foreground"
          >
            {label}
            {/* Model text comes from untrusted evidence; show the real host when the label hides it. */}
            {labelHost(label) !== new URL(href).host.toLowerCase() && (
              <span className="ml-1 text-xs text-muted-foreground">({new URL(href).host})</span>
            )}
          </a>
        ) : (
          label
        ),
      );
      return;
    }

    nodes.push(showEscapes(part));
  });

  return nodes;
}

function isMarkdownTableSeparator(line: string) {
  // A lone `---` is a horizontal rule, so a single-column separator needs a pipe.
  return (
    /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line) ||
    /^\s*\|\s*:?-{3,}:?\s*\|\s*$/.test(line)
  );
}

function splitMarkdownTableRow(line: string) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

/** A chart block with a known type but no rows: say so instead of printing its JSON. */
function isEmptyChartBlock(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const { type, data } = parsed as Record<string, unknown>;
    return (type === "line" || type === "bar" || type === "area") && (!Array.isArray(data) || data.length === 0);
  } catch {
    return false;
  }
}

function parseSreChartBlock(value: string): ParsedSreChart | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return null;

  const record = parsed as Record<string, unknown>;
  const type =
    record.type === "line"
      ? "line"
      : record.type === "bar"
        ? "bar"
        : record.type === "area"
          ? "area"
          : null;
  const xKey = typeof record.xKey === "string" ? record.xKey : null;
  const rawSeries = Array.isArray(record.series)
    ? record.series.slice(0, SRE_CHART_LIMITS.maxSeries)
    : [];
  const rawData = Array.isArray(record.data) ? record.data.slice(0, SRE_CHART_LIMITS.maxRows) : [];

  if (!type || !xKey || rawSeries.length === 0 || rawData.length === 0)
    return null;

  const series = rawSeries.flatMap((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      return [];

    const itemRecord = item as Record<string, unknown>;
    const key = typeof itemRecord.key === "string" ? itemRecord.key : null;
    const label =
      typeof itemRecord.label === "string" && itemRecord.label.trim()
        ? itemRecord.label.trim()
        : key;
    return key && label ? [{ key, label: label.slice(0, 48) }] : [];
  });

  if (series.length === 0) return null;

  const rawSources = Array.isArray(record.sources)
    ? record.sources.slice(0, SRE_CHART_LIMITS.maxSources)
    : record.source
      ? [record.source]
      : [];
  const sources = rawSources.flatMap((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return [];
    }

    const sourceRecord = item as Record<string, unknown>;
    const label =
      safeChartText(sourceRecord.label, 64) ??
      safeChartText(sourceRecord.name, 64) ??
      safeChartText(sourceRecord.type, 64);
    if (!label) {
      return [];
    }

    const evidenceIds = Array.isArray(sourceRecord.evidenceIds)
      ? sourceRecord.evidenceIds
          .flatMap((id) => {
            const text = safeChartText(id, 80);
            return text ? [text] : [];
          })
          .slice(0, SRE_CHART_LIMITS.maxEvidenceIdsPerSource)
      : [];

    return [
      {
        label,
        type: safeChartText(sourceRecord.type, 40) ?? undefined,
        query: safeChartText(sourceRecord.query, 120) ?? undefined,
        evidenceIds,
      },
    ];
  });

  const data = rawData.flatMap((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      return [];

    const itemRecord = item as Record<string, unknown>;
    const labelValue = itemRecord[xKey];
    const row: Record<string, string | number | null> = {
      label:
        typeof labelValue === "number" || typeof labelValue === "string"
          ? String(labelValue).slice(0, 80)
          : "",
    };

    series.forEach((entry, index) => {
      const rawValue = itemRecord[entry.key];
      row[`series${index}`] =
        typeof rawValue === "number" && Number.isFinite(rawValue)
          ? rawValue
          : null;
    });

    return row.label ? [row] : [];
  });

  if (
    data.length === 0 ||
    data.every((row) => series.every((_, index) => row[`series${index}`] === null))
  )
    return null;

  return {
    title:
      typeof record.title === "string" && record.title.trim()
        ? record.title.trim().slice(0, 80)
        : undefined,
    description:
      typeof record.description === "string" && record.description.trim()
        ? record.description.trim().slice(0, 160)
        : undefined,
    type,
    data,
    series,
    sources,
  };
}

function SreInlineChart({ chart }: { chart: ParsedSreChart }) {
  const showBrush = chart.data.length > 12;
  const chartConfig = chart.series.reduce<ChartConfig>(
    (config, series, index) => {
      config[`series${index}`] = {
        label: series.label,
        color: CHART_COLORS[index] ?? CHART_COLORS[0],
      };
      return config;
    },
    {},
  );
  const latestRow = chart.data.at(-1);
  const latestMetrics = latestRow
    ? chart.series.map((series, index) => ({
        label: series.label,
        value: latestRow[`series${index}`],
      }))
    : [];

  return (
    <div
      role="group"
      aria-label={chart.title ?? "Copilot evidence chart"}
      className="rounded-lg border bg-background p-3 shadow-sm"
    >
      {(chart.title ||
        chart.description ||
        chart.sources.length > 0 ||
        latestMetrics.length > 0) && (
        <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            {chart.title && (
              <p className="text-sm font-medium">{chart.title}</p>
            )}
            {chart.description && (
              <p className="mt-1 text-xs text-muted-foreground">
                {chart.description}
              </p>
            )}
            {chart.sources.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {chart.sources.map((source, sourceIndex) => (
                  <span
                    key={`${sourceIndex}-${source.label}`}
                    title={[
                      source.label,
                      source.type,
                      source.query,
                      source.evidenceIds.length > 0
                        ? `Evidence: ${source.evidenceIds.join(", ")}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    className="inline-flex max-w-full min-w-0 items-center gap-1.5 whitespace-nowrap rounded-full border bg-muted/30 px-2 py-0.5 text-[11px] text-muted-foreground"
                  >
                    <span className="shrink-0 font-medium text-foreground/80">
                      Source
                    </span>
                    <span className="max-w-36 truncate sm:max-w-48">
                      {source.label}
                    </span>
                    {source.type && (
                      <span className="shrink-0 text-muted-foreground">
                        {source.type}
                      </span>
                    )}
                    {source.evidenceIds.length > 0 && (
                      <span className="shrink-0 text-muted-foreground">
                        {source.evidenceIds.length} evidence
                      </span>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>
          {latestMetrics.length > 0 && (
            <div className="flex shrink-0 flex-wrap gap-2">
              {latestMetrics.map((metric, metricIndex) => (
                <div
                  key={`${metricIndex}-${metric.label}`}
                  className="rounded-md border bg-muted/30 px-2 py-1"
                >
                  <span className="block max-w-28 truncate text-[11px] text-muted-foreground">
                    {metric.label}
                  </span>
                  <span className="block font-mono text-xs font-medium tabular-nums">
                    {metric.value ?? "No data"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <ChartContainer config={chartConfig} className="h-56 w-full">
        {chart.type === "bar" ? (
          <BarChart
            data={chart.data}
            margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              minTickGap={16}
            />
            <YAxis tickLine={false} axisLine={false} width={36} />
            <ChartTooltip content={<ChartTooltipContent />} />
            <ChartLegend content={<ChartLegendContent />} />
            {chart.series.map((_, index) => (
              <Bar
                key={`series${index}`}
                dataKey={`series${index}`}
                fill={`var(--color-series${index})`}
                radius={4}
              />
            ))}
            {showBrush && (
              <Brush
                dataKey="label"
                height={20}
                travellerWidth={8}
                fill="var(--muted)"
                stroke="var(--border)"
              />
            )}
          </BarChart>
        ) : chart.type === "line" ? (
          <LineChart
            data={chart.data}
            margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              minTickGap={16}
            />
            <YAxis tickLine={false} axisLine={false} width={36} />
            <ChartTooltip content={<ChartTooltipContent />} />
            <ChartLegend content={<ChartLegendContent />} />
            {chart.series.map((_, index) => (
              <Line
                key={`series${index}`}
                type="monotone"
                dataKey={`series${index}`}
                stroke={`var(--color-series${index})`}
                strokeWidth={2}
                dot={false}
              />
            ))}
            {showBrush && (
              <Brush
                dataKey="label"
                height={20}
                travellerWidth={8}
                fill="var(--muted)"
                stroke="var(--border)"
              />
            )}
          </LineChart>
        ) : (
          <AreaChart
            data={chart.data}
            margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
          >
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              minTickGap={16}
            />
            <YAxis tickLine={false} axisLine={false} width={36} />
            <ChartTooltip content={<ChartTooltipContent />} />
            <ChartLegend content={<ChartLegendContent />} />
            {chart.series.map((_, index) => (
              <Area
                key={`series${index}`}
                type="monotone"
                dataKey={`series${index}`}
                fill={`var(--color-series${index})`}
                fillOpacity={0.18}
                stroke={`var(--color-series${index})`}
                strokeWidth={2}
              />
            ))}
            {showBrush && (
              <Brush
                dataKey="label"
                height={20}
                travellerWidth={8}
                fill="var(--muted)"
                stroke="var(--border)"
              />
            )}
          </AreaChart>
        )}
      </ChartContainer>
    </div>
  );
}

function VirtualizedLargeOutput({ lines }: { lines: string[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => LARGE_OUTPUT_LINE_HEIGHT,
    overscan: 12,
    initialRect: { width: 800, height: 384 },
  });

  return (
    <div className="overflow-hidden rounded-lg border bg-muted/20" data-sentry-block>
      <div className="border-b bg-background px-3 py-2 text-xs text-muted-foreground">
        Large output · {lines.length.toLocaleString()} lines
      </div>
      <div
        ref={scrollRef}
        role="region"
        aria-label={`Large Copilot output, ${lines.length} lines`}
        tabIndex={0}
        className="h-96 overflow-auto font-mono text-xs leading-5 [scrollbar-gutter:stable]"
      >
        <div
          data-testid="virtualized-large-output"
          className="relative min-w-max"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((virtualLine) => (
            <div
              key={virtualLine.key}
              data-index={virtualLine.index}
              className="absolute left-0 top-0 flex h-5 w-full min-w-max whitespace-pre px-3"
              style={{ transform: `translateY(${virtualLine.start}px)` }}
            >
              <span
                aria-hidden="true"
                className="mr-3 inline-block w-12 shrink-0 select-none text-right text-muted-foreground/60"
              >
                {virtualLine.index + 1}
              </span>
              <span>{lines[virtualLine.index] || " "}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function SreMessageContent({
  content,
  isStreaming = false,
  citations,
}: {
  content: string;
  /** The reply is still arriving, so an unclosed chart fence is not an error yet. */
  isStreaming?: boolean;
  /** Evidence the reply cites. When given, cited ids render as "[1]" markers with a source list. */
  citations?: SreChatCitation[];
}) {
  const cite: CitationContext | undefined = citations
    ? { byId: new Map(citations.map((item) => [item.id.toLowerCase(), item])), order: [] }
    : undefined;
  const lines = content.replace(/\r\n/g, "\n").split("\n");

  if (lines.length >= LARGE_OUTPUT_LINE_THRESHOLD) {
    return <VirtualizedLargeOutput lines={lines} />;
  }

  const rendered: ReactNode[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);

    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 2;
      rendered.push(
        <p
          key={`heading-${index}`}
          className={cn(
            "font-semibold leading-6 text-foreground",
            level <= 2 ? "mt-2 text-base" : "mt-1 text-sm",
          )}
        >
          {renderInlineMarkdown(headingMatch[2] ?? "", cite)}
        </p>,
      );
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      const language = trimmed.slice(3).trim();
      let codeIndex = index + 1;

      while (
        codeIndex < lines.length &&
        !(lines[codeIndex] ?? "").trim().startsWith("```")
      ) {
        codeLines.push(lines[codeIndex] ?? "");
        codeIndex += 1;
      }

      if (language === "chart" && codeIndex >= lines.length && isStreaming) {
        // Still streaming: the closing fence has not arrived, so there is no chart to draw yet.
        rendered.push(
          <p key={`chart-pending-${index}`} className="text-xs text-muted-foreground">
            Preparing chart…
          </p>,
        );
        index = codeIndex;
        continue;
      }

      if (language === "chart") {
        const chartSource = codeLines.join("\n");
        const chart = parseSreChartBlock(chartSource);
        if (!chart && isEmptyChartBlock(chartSource)) {
          rendered.push(
            <p key={`chart-empty-${index}`} className="text-xs text-muted-foreground">
              No data to chart
            </p>,
          );
          index = codeIndex;
          continue;
        }
        if (chart) {
          rendered.push(
            <SreInlineChart key={`chart-${index}`} chart={chart} />,
          );
          index = codeIndex;
          continue;
        }
      }

      rendered.push(
        <pre
          key={`code-${index}`}
          className="overflow-x-auto rounded-lg border bg-muted/30 p-3 text-xs leading-5"
        >
          {language && (
            <span className="mb-2 block text-[11px] font-medium text-muted-foreground">
              {language}
            </span>
          )}
          <code className="font-mono">{codeLines.join("\n")}</code>
        </pre>,
      );
      index = codeIndex;
      continue;
    }

    if (
      trimmed.includes("|") &&
      isMarkdownTableSeparator(lines[index + 1] ?? "")
    ) {
      const header = splitMarkdownTableRow(trimmed);
      const rows: string[][] = [];
      let tableIndex = index + 2;

      while (
        tableIndex < lines.length &&
        (lines[tableIndex] ?? "").trim().includes("|")
      ) {
        rows.push(splitMarkdownTableRow(lines[tableIndex] ?? ""));
        tableIndex += 1;
      }

      rendered.push(
        <div
          key={`table-${index}`}
          className="overflow-hidden rounded-lg border"
        >
          <Table className="bg-background text-xs">
            <TableHeader>
              <TableRow>
                {header.map((cell, cellIndex) => (
                  <TableHead
                    key={`${cell}-${cellIndex}`}
                    className="h-8 whitespace-normal px-3 first:pl-3"
                  >
                    {renderInlineMarkdown(cell, cite)}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row, rowIndex) => (
                <TableRow key={`row-${rowIndex}`}>
                  {header.map((_, cellIndex) => (
                    <TableCell
                      key={`cell-${rowIndex}-${cellIndex}`}
                      className="whitespace-normal px-3 py-2 first:pl-3"
                    >
                      {renderInlineMarkdown(row[cellIndex] ?? "", cite)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>,
      );
      index = tableIndex - 1;
      continue;
    }

    const orderedMatch = /^(\d+)\.\s+(.*)$/.exec(trimmed);
    const unorderedMatch = /^[-*]\s+(.*)$/.exec(trimmed);

    // Horizontal rules add noise between short report sections.
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) continue;

    if (!trimmed) {
      rendered.push(
        <div key={`break-${index}`} className="h-1" aria-hidden="true" />,
      );
      continue;
    }

    if (orderedMatch) {
      rendered.push(
        <div key={`${line}-${index}`} className="flex gap-2">
          <span className="mt-px min-w-5 shrink-0 font-medium text-muted-foreground">
            {orderedMatch[1]}.
          </span>
          <span className="min-w-0">
            {renderInlineMarkdown(orderedMatch[2] ?? "", cite)}
          </span>
        </div>,
      );
      continue;
    }

    if (unorderedMatch) {
      rendered.push(
        <div key={`${line}-${index}`} className="flex gap-2">
          <span className="mt-px shrink-0 text-muted-foreground">-</span>
          <span className="min-w-0">
            {renderInlineMarkdown(unorderedMatch[1] ?? "", cite)}
          </span>
        </div>,
      );
      continue;
    }

    rendered.push(
      <p key={`${line}-${index}`}>{renderInlineMarkdown(trimmed, cite)}</p>,
    );
  }

  return (
    // A long URL, ID or token wraps inside the bubble instead of running out of it.
    <div className="flex flex-col gap-2 break-words" data-sentry-block>
      {rendered}
      {cite && <CitationFootnotes context={cite} />}
    </div>
  );
}
