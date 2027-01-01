"use client";

import * as React from "react";
import { format } from "date-fns";
import { Bar, BarChart, ReferenceArea, XAxis, YAxis, ResponsiveContainer, Cell, Tooltip } from "recharts";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartNoAxesColumn, TriangleAlert } from "lucide-react";
import { PanelState } from "./panel-state";
import { ChartContainer } from "@/components/ui/chart";
import { formatUptime } from "./monitor-actions";
import { useHydrated } from "@/hooks/use-hydrated";

// Phones: the date row plus a legend of five entries that wraps to two lines (3 lines of ~16.5px + 2 x 4px gaps + 12px bottom padding, border-box).
// The loading placeholder and the real legend share it, so the card does not grow when data arrives. Wide screens keep one line.
const LEGEND_MIN_HEIGHT = "min-h-[4.4rem] sm:min-h-0"

/** One bar: a single check (no `end`) or a time bucket of checks. */
export interface AvailabilityPoint {
  t: number;
  /** End of the bucket; absent for a single check. */
  end?: number;
  total: number;
  up: number;
  locationCode?: string | null;
  locationName?: string | null;
  locationFlag?: string | null;
  /** Before the monitor was created, or past retention: drawn empty, never as down. */
  outside?: "created" | "retention";
}

export type AvailabilityState = "up" | "partial" | "down" | "none" | "outside";

export function availabilityState(point: Pick<AvailabilityPoint, "total" | "up" | "outside">): AvailabilityState {
  if (point.outside) return "outside";
  if (point.total === 0) return "none";
  if (point.up === point.total) return "up";
  return point.up === 0 ? "down" : "partial";
}

// Status fills with a word beside each (legend and tooltip), as DESIGN.md asks of charts.
const STATES = {
  up: { label: "Up", fill: "var(--success)", text: "text-success" },
  partial: { label: "Some failed", fill: "var(--warning)", text: "text-warning" },
  down: { label: "Down", fill: "var(--failure)", text: "text-failure" },
  none: { label: "No checks", fill: "var(--muted-foreground)", text: "text-muted-foreground" },
} as const;

const chartConfig = {
  up: { label: "Up", color: "var(--success)" },
  down: { label: "Down", color: "var(--failure)" },
};

interface AvailabilityBarChartProps {
  data: AvailabilityPoint[];
  /** Line under the title; says what one bar is. */
  description?: string;
  /** Label under the first bar (the last one reads "Now"). Defaults to the first bar's time. */
  startLabel?: string;
  headerActions?: React.ReactNode;
  /** Info icon beside the title, explaining what the chart shows. */
  titleInfo?: React.ReactNode;
  /** Maintenance spans (ms) shaded behind the bars of the buckets they overlap. */
  maintenance?: { start: number; end: number }[];
  /** Muted note under the chart, inside the card. */
  footer?: React.ReactNode;
  /** Fill the parent's height (the bars grow) instead of the fixed chart height. */
  fill?: boolean;
  loading?: boolean;
  /** Older data shown while the next range loads. */
  stale?: boolean;
  error?: string | null;
  onRetry?: () => void;
  empty?: { heading: string; hint: string };
}

type Row = AvailabilityPoint & { key: string; state: AvailabilityState; value: number };

type ChartMouseState = {
  activePayload?: Array<{ payload?: Row } | undefined>;
  activeCoordinate?: { x: number; y: number };
};

export function formatPointTime(point: Pick<AvailabilityPoint, "t" | "end">): string {
  if (point.end === undefined) return format(new Date(point.t), "MMM d, h:mm a");
  const sameDay = new Date(point.t).toDateString() === new Date(point.end).toDateString();
  return `${format(new Date(point.t), "MMM d, h:mm a")} – ${format(new Date(point.end), sameDay ? "h:mm a" : "MMM d, h:mm a")}`;
}

export function AvailabilityTooltip({ point }: { point: AvailabilityPoint }) {
  const state = availabilityState(point);
  return (
    <div className="min-w-[200px] max-w-[260px] rounded-lg border border-border bg-background/95 p-3 text-sm shadow-xl backdrop-blur">
      <p className="mb-2 text-center font-medium text-foreground">{formatPointTime(point)}</p>
      {state === "outside" ? (
        <p className="text-muted-foreground">
          {point.outside === "created" ? "Before this monitor was created." : "Past retention: no longer kept."}
        </p>
      ) : (
        <div className="space-y-1">
          {(point.locationName || point.locationCode) && (
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Location</span>
              <span className="ml-3 text-right font-medium text-foreground">
                {point.locationFlag ? `${point.locationFlag} ` : ""}
                {point.locationName || point.locationCode}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Status</span>
            <span className={`ml-3 flex items-center font-medium ${STATES[state].text}`}>
              <span className="mr-2 inline-flex h-2 w-2 rounded-full" style={{ background: STATES[state].fill }} />
              {STATES[state].label}
            </span>
          </div>
          {point.end !== undefined && point.total > 0 && (
            <>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Uptime</span>
                <span className="ml-3 font-medium text-foreground">{formatUptime((point.up / point.total) * 100)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Checks up</span>
                <span className="ml-3 font-medium text-foreground tabular-nums">
                  {point.up} of {point.total}
                </span>
              </div>
            </>
          )}
          {state === "none" && <p className="text-xs text-muted-foreground">No counted checks: paused, in maintenance, or none due.</p>}
        </div>
      )}
    </div>
  );
}

/** What the bars show, in words, for screen readers. */
export function summaryText(rows: { state: AvailabilityState }[]): string {
  const count = (state: AvailabilityState) => rows.filter((row) => row.state === state).length;
  const outside = count("outside");
  const parts = (["up", "partial", "down", "none"] as const)
    .filter((state) => count(state) > 0)
    .map((state) => `${count(state)} ${STATES[state].label.toLowerCase()}`);
  // Outside buckets draw no bar: count them apart, so the bar total matches what is on screen.
  const bars = rows.length - outside;
  return `${bars} ${bars === 1 ? "bar" : "bars"}: ${parts.join(", ")}.${outside > 0 ? ` ${outside} earlier ${outside === 1 ? "period has" : "periods have"} no data.` : ""}`;
}

export function AvailabilityBarChart({
  data,
  description,
  startLabel,
  headerActions,
  titleInfo,
  maintenance,
  footer,
  fill = false,
  loading = false,
  stale = false,
  error,
  onRetry,
  empty,
}: AvailabilityBarChartProps) {
  const [tooltip, setTooltip] = React.useState<{ left: number; top: number; key: string } | null>(null);
  const chartRef = React.useRef<HTMLDivElement>(null);
  // The first bar's time is in the viewer's zone, which the server does not know (#418).
  const hydrated = useHydrated();

  const rows: Row[] = React.useMemo(
    () =>
      data.map((point) => {
        const state = availabilityState(point);
        // No checks: a short grey tick, so a gap reads as missing data, not as a status.
        return { ...point, key: String(point.t), state, value: state === "outside" ? 0 : state === "none" ? 0.2 : 1 };
      }),
    [data],
  );
  const present = new Set(rows.map((row) => row.state));
  // Bars the spans touch: from the first bucket that ends after a span starts to the last that starts before it ends.
  const bands = (() => {
    const ranges = (maintenance ?? []).flatMap((span) => {
      const hit = rows.map((row, i) => (row.end !== undefined && row.end > span.start && row.t < span.end ? i : -1)).filter((i) => i >= 0);
      return hit.length ? [[hit[0], hit[hit.length - 1]] as [number, number]] : [];
    });
    // Two spans in one bar (or touching bars) are one band: no duplicate keys, no double shading.
    const merged: [number, number][] = [];
    for (const range of ranges.sort((a, b) => a[0] - b[0])) {
      const last = merged[merged.length - 1];
      if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
      else merged.push([...range]);
    }
    return merged.map(([a, b]) => ({ x1: rows[a].key, x2: rows[b].key }));
  })();
  const hasChecks = rows.some((row) => row.total > 0);
  // Resolved from the current rows, so a refresh updates a tooltip the pointer is still over.
  const hovered = tooltip ? rows.find((row) => row.key === tooltip.key) : undefined;

  const handleMouseMove = React.useCallback((state: ChartMouseState) => {
    const point = state?.activePayload?.[0]?.payload;
    const at = state?.activeCoordinate;
    if (!chartRef.current || !point || !at) {
      setTooltip(null);
      return;
    }
    // Keep the whole tooltip (at most 260px wide, centred on left) inside the chart.
    const width = chartRef.current.clientWidth;
    const half = Math.min(130, width / 2);
    const left = Math.min(Math.max(at.x, half), width - half);
    const top = Math.min(Math.max(at.y + 12, 12), chartRef.current.clientHeight - 12);
    setTooltip({ left, top, key: point.key });
  }, []);

  const header = (
    <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 p-4 pb-2">
      <div className="min-w-0">
        <div className="mb-1 flex items-center gap-1">
          <CardTitle className="whitespace-nowrap text-base font-semibold">Availability overview</CardTitle>
          {titleInfo}
        </div>
        {/* Short windows drop the caption so the bars keep their height. */}
        {description && (
          <CardDescription className="[@media(min-width:1024px)_and_(max-height:760px)]:hidden">{description}</CardDescription>
        )}
      </div>
      {/* min-w-0 lets the controls wrap inside the card at 390px instead of overflowing it. */}
      {headerActions ? <div className="min-w-0 max-w-full">{headerActions}</div> : null}
    </CardHeader>
  );
  const bodyClass = fill ? "relative min-h-[72px] flex-1 p-3 pt-0" : "relative h-[120px] p-3";

  let body: React.ReactNode;
  if (error && !hasChecks) {
    body = (
      <PanelState
        compact={!fill}
        icon={TriangleAlert}
        role="alert"
        title={error}
        action={onRetry ? <Button type="button" variant="outline" size="sm" onClick={onRetry}>Try again</Button> : undefined}
      />
    );
  } else if (loading && rows.length === 0) {
    body = <Skeleton className="h-full w-full" role="status" aria-label="Loading availability" />;
  } else if (!hasChecks) {
    body = (
      <PanelState
        compact={!fill}
        icon={ChartNoAxesColumn}
        title={empty?.heading ?? "No availability data"}
        hint={empty?.hint ?? "Availability will appear here after the first check."}
      />
    );
  } else {
    body = (
      <div
        className={`relative h-full w-full transition-opacity ${stale ? "opacity-60" : ""}`}
        ref={chartRef}
        aria-busy={stale || undefined}
        onMouseLeave={() => setTooltip(null)}
      >
        <p className="sr-only">{summaryText(rows)}</p>
        <ChartContainer config={chartConfig} className="h-full w-full" aria-hidden>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              data={rows}
              margin={{ top: 5, right: 5, left: 5, bottom: 0 }}
              maxBarSize={24}
              barCategoryGap="10%"
              onMouseMove={handleMouseMove}
              onMouseLeave={() => setTooltip(null)}
            >
              <XAxis dataKey="key" type="category" hide />
              {/* Headroom above the bars, where a maintenance band shows. */}
              <YAxis type="number" hide domain={[0, bands.length ? 1.18 : 1]} />
              <Tooltip cursor={false} content={() => null} />
              {bands.map((band) => (
                // Purple is the maintenance colour (DESIGN.md); the bars keep their status fill on top.
                <ReferenceArea key={band.x1} x1={band.x1} x2={band.x2} fill="var(--type-purple)" fillOpacity={0.16} stroke="none" ifOverflow="visible" />
              ))}
              <Bar dataKey="value" radius={1} isAnimationActive={false}>
                {rows.map((row) => (
                  <Cell
                    key={row.key}
                    fill={row.state === "outside" ? "transparent" : STATES[row.state].fill}
                  />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </ChartContainer>
        {tooltip && hovered ? (
          <div className="pointer-events-none absolute z-20 -translate-x-1/2" style={{ left: tooltip.left, top: tooltip.top }}>
            <AvailabilityTooltip point={hovered} />
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <Card className={fill ? "flex h-full flex-col shadow-sm" : "shadow-sm"}>
      {header}
      <CardContent className={bodyClass}>{body}</CardContent>
      {/* Without bars (loading, empty, error) the legend rows are reserved, so the card keeps one height. */}
      {!hasChecks && <div className={`px-4 pb-3 text-[11px] ${LEGEND_MIN_HEIGHT}`} aria-hidden="true">&nbsp;</div>}
      {hasChecks && (
        <div className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 pb-3 text-[11px] text-muted-foreground ${LEGEND_MIN_HEIGHT}`}>
          <span className="tabular-nums">{startLabel ?? (hydrated ? format(new Date(rows[0].t), "MMM d, h:mm a") : "")}</span>
          <ul className="order-last flex w-full flex-wrap items-center gap-x-3 gap-y-1 sm:order-none sm:w-auto" aria-label="Legend">
            {bands.length > 0 && (
              <li className="flex items-center gap-1">
                <span className="inline-block h-2 w-2 rounded-[2px] bg-type-purple/30" />
                Maintenance
              </li>
            )}
            {(["up", "partial", "down", "none"] as const)
              .filter((state) => present.has(state))
              .map((state) => (
                <li key={state} className="flex items-center gap-1">
                  <span
                    className="inline-block h-2 w-2 rounded-[2px]"
                    style={{ background: STATES[state].fill }}
                  />
                  {STATES[state].label}
                </li>
              ))}
          </ul>
          <span className="ml-auto">Now</span>
        </div>
      )}
      {footer ? <div className="px-4 pb-3 text-xs text-muted-foreground">{footer}</div> : null}
    </Card>
  );
}
