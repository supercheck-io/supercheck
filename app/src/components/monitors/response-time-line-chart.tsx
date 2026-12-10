"use client";

import * as React from "react";
import { addDays, addHours, format, startOfDay, startOfHour } from "date-fns";
import { Line, LineChart, CartesianGrid, ReferenceArea, XAxis, YAxis, ResponsiveContainer, Tooltip } from "recharts";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartConfig, ChartContainer } from "@/components/ui/chart";
import { formatResponseTime } from "@/lib/format-response-time";

const chartConfig = {
  time: {
    label: "Response time",
    color: "var(--chart-2)",
  },
} satisfies ChartConfig;

export interface ResponseTimeChartDataPoint {
  name: string;
  /** Bucket start (ms). When every point has it the x axis is a time scale with its own ticks (see `range`). */
  t?: number;
  time: number | null; // null (no response, or no checks in the bucket) leaves a gap
  firstToken?: number | null; // AI endpoint preset only
  fullDate?: string;
  /** A single check (heartbeat run): its status. Buckets leave it out. */
  isUp?: boolean;
  /** A bucket: how many checks it holds and how many of them were up. */
  total?: number;
  up?: number;
  locationCode?: string | null;
  locationName?: string | null;
  locationFlag?: string | null;
}

interface ResponseTimeBarChartProps {
  data: ResponseTimeChartDataPoint[];
  /** AI endpoint preset: draw a dashed first-token series beside the total time. */
  showFirstToken?: boolean;
  /** Card title: what is measured, by monitor type ("Latency", "Connect time", "Run duration"). */
  title?: string;
  /** Range of bucketed data, which sets the x ticks: every 3 hours on 24h, every 12 hours on 7d, every day on 30d. */
  range?: "24h" | "7d" | "30d";
  /** End of the x axis (ms, now): the newest bucket starts before it, and maintenance inside that bucket is shaded up to it. */
  until?: number;
  /** Maintenance spans (ms) shaded behind the line. */
  maintenance?: { start: number; end: number }[];
  /** Line under the title. */
  description?: string;
  /** Replaces the default empty-state copy (a heartbeat has no duration until /start is called). */
  empty?: { description?: string; heading: string; hint: string };
  /** Controls at the right of the card header. */
  headerActions?: React.ReactNode;
  /** Tooltip value format (a heartbeat's run duration uses the same format as its Last run stat). */
  formatValue?: (ms: number) => string;
  /** Info icon beside the title, explaining what the chart shows. */
  titleInfo?: React.ReactNode;
  loading?: boolean;
  /** Older data shown while the next range loads. */
  stale?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

/** Axis from 0 to a round top, with up to 5 even steps (1, 2, 2.5, 5 or 10 times a power of ten), each at least 1 ms. */
export function niceAxis(max: number): { top: number; ticks: number[] } {
  // Labels round to whole ms, so a smaller step would print "0 ms" on every tick of an all-zero series.
  const top = Math.max(max, 5);
  const raw = top / 5;
  const power = 10 ** Math.floor(Math.log10(raw));
  // Whole-ms steps only: a 2.5 ms step would label its 2.5 and 7.5 lines "3 ms" and "8 ms".
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((candidate) => candidate >= raw && Number.isInteger(candidate)) ?? 10 * power;
  const count = Math.ceil(top / step);
  return { top: count * step, ticks: Array.from({ length: count + 1 }, (_, i) => Math.round(i * step * 1000) / 1000) };
}

const TICK_FORMAT = { "24h": "HH:mm", "7d": "EEE HH:mm", "30d": "MMM d" } as const;

/** Local wall-clock ticks inside [first, last]: 3-hourly (24h), 12-hourly (7d) or daily (30d), so a label never repeats. */
export function timeTicks(range: "24h" | "7d" | "30d", first: number, last: number): number[] {
  const ticks: number[] = [];
  const step = range === "24h" ? 3 : 12;
  let cursor = range === "30d" ? startOfDay(first) : startOfHour(first);
  while (cursor.getTime() < first || (range !== "30d" && cursor.getHours() % step !== 0)) {
    cursor = range === "30d" ? addDays(cursor, 1) : addHours(cursor, 1);
  }
  // Next local boundary, not a fixed number of hours: across a DST change the ticks stay on 00:00, 03:00, ...
  const next = (at: Date) => {
    if (range === "30d") return addDays(at, 1);
    let n = addHours(at, 1);
    while (n.getHours() % step !== 0) n = addHours(n, 1);
    return n;
  };
  for (; cursor.getTime() <= last; cursor = next(cursor)) ticks.push(cursor.getTime());
  return ticks;
}

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex items-center justify-between">
    <span className="text-muted-foreground">{label}</span>
    <span className="ml-3 text-right font-medium tabular-nums">{children}</span>
  </div>
);

export const ResponseTimeTooltip = ({
  active,
  payload,
  label,
  formatValue = formatResponseTime,
}: {
  active?: boolean;
  payload?: Array<{ payload: ResponseTimeChartDataPoint }>;
  label?: string;
  formatValue?: (ms: number) => string;
}) => {
  if (!active || !payload?.length) return null;
  const data = payload[0].payload;
  const bucket = data.total !== undefined;
  return (
    <div className="min-w-[180px] rounded-lg border bg-background p-3 text-sm shadow-lg">
      <p className="mb-2 text-center font-medium">{data.fullDate || label}</p>
      <div className="space-y-1">
        {(data.locationName || data.locationCode) && (
          <Row label="Location">
            {data.locationFlag ? `${data.locationFlag} ` : ""}
            {data.locationName || data.locationCode}
          </Row>
        )}
        {data.isUp !== undefined && (
          <Row label="Status">
            <span className={data.isUp ? "text-success" : "text-failure"}>{data.isUp ? "Up" : "Down"}</span>
          </Row>
        )}
        <Row label={bucket ? "Average" : "Response"}>{data.time !== null ? formatValue(data.time) : bucket && data.up ? "No latency recorded" : bucket && data.total ? "No up checks" : "N/A"}</Row>
        {typeof data.firstToken === "number" && <Row label="First token">{formatResponseTime(Math.round(data.firstToken))}</Row>}
        {bucket && <Row label="Checks up">{data.total ? `${data.up} of ${data.total}` : "None"}</Row>}
      </div>
    </div>
  );
};

function Frame({ title, titleInfo, description, headerActions, keepCaption = false, children }: { title: string; titleInfo?: React.ReactNode; description?: React.ReactNode; headerActions?: React.ReactNode; keepCaption?: boolean; children: React.ReactNode }) {
  return (
    <Card className="flex h-full min-h-[335px] flex-col shadow-sm lg:min-h-0">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 p-4 pb-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <CardTitle className="text-base font-semibold">{title}</CardTitle>
            {titleInfo}
          </div>
          {/* Short windows drop the caption so the line keeps its height, unless it also explains the dashed line. */}
          {description && (
            <CardDescription className={`text-sm ${keepCaption ? "" : "[@media(min-width:1024px)_and_(max-height:760px)]:hidden"}`}>{description}</CardDescription>
          )}
        </div>
        {headerActions ? <div className="shrink-0">{headerActions}</div> : null}
      </CardHeader>
      {children}
    </Card>
  );
}

export function ResponseTimeBarChart({
  data,
  showFirstToken = false,
  title = "Response time",
  range,
  until,
  maintenance,
  description,
  empty,
  headerActions,
  titleInfo,
  loading = false,
  stale = false,
  error,
  onRetry,
  formatValue,
}: ResponseTimeBarChartProps) {
  const points = React.useMemo(
    () => (Array.isArray(data) ? data.filter((p) => p && typeof p.name === "string" && (p.time === null || (typeof p.time === "number" && p.time >= 0))) : []),
    [data],
  );
  const times = points.map((p) => p.time).filter((t): t is number => t !== null);
  const caption = description ?? "Response times of the latest checks.";

  if (error && times.length === 0) {
    return (
      <Frame title={title} titleInfo={titleInfo} description={caption} headerActions={headerActions}>
        <CardContent className="flex flex-1 flex-col items-center justify-center gap-2 text-center" role="alert">
          <p className="text-sm text-muted-foreground">{error}</p>
          {onRetry && (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Try again
            </Button>
          )}
        </CardContent>
      </Frame>
    );
  }
  if (loading && points.length === 0) {
    return (
      <Frame title={title} titleInfo={titleInfo} description={caption} headerActions={headerActions}>
        <CardContent className="flex-1 p-4 pt-0">
          <Skeleton className="h-[280px] w-full lg:h-full" role="status" aria-label="Loading response times" />
        </CardContent>
      </Frame>
    );
  }
  // Buckets whose checks all failed have no time but still get their red marker on the axis.
  if (times.length === 0 && !points.some((p) => p.total !== undefined && p.up !== undefined && p.up < p.total)) {
    return (
      <Frame title={title} titleInfo={titleInfo} description={empty?.description ?? caption} headerActions={headerActions}>
        <CardContent className="flex flex-1 items-center justify-center">
          <div className="py-6 text-center">
            <p className="font-medium text-muted-foreground">{empty?.heading ?? "No response data"}</p>
            <p className="mt-1 text-sm text-muted-foreground">{empty?.hint ?? "Response times will appear here after the first successful check."}</p>
          </div>
        </CardContent>
      </Frame>
    );
  }

  // Always from 0, so the height of the line is the size of the response; the top is a round number.
  const axis = niceAxis(Math.max(...times, ...points.map((p) => p.firstToken ?? 0)));
  const timed = points.length > 1 && points.every((p) => typeof p.t === "number");
  const domainFrom = timed ? points[0].t! : 0;
  const domainTo = timed ? Math.max(points[points.length - 1].t!, until ?? 0) : 0;
  const xTicks = timed && range ? timeTicks(range, domainFrom, domainTo) : undefined;
  // Checks that failed inside a bucket: a red marker on the line, or on the axis when no check in it was up.
  const marked = points.map((p) => ({ ...p, marker: p.total !== undefined && p.up !== undefined && p.up < p.total ? (p.time ?? 0) : null }));
  const hasMarkers = marked.some((p) => p.marker !== null);
  const bands = timed ? (maintenance ?? []).map((m) => ({ x1: Math.max(m.start, domainFrom), x2: Math.min(m.end, domainTo) })).filter((m) => m.x2 > m.x1) : [];
  const notes = [hasMarkers ? "Red dots: periods with failed checks." : "", bands.length ? "Shaded: maintenance." : ""].filter(Boolean).join(" ");
  // A point with gaps on both sides draws no line segment, so it gets a dot; a short series of single checks dots every
  // point, and a failed run (heartbeat) always keeps its red dot.
  const dotted = (i: number) =>
    (points.length <= 40 && points[i]?.total === undefined) || points[i]?.isUp === false || ((points[i - 1]?.time ?? null) === null && (points[i + 1]?.time ?? null) === null);

  return (
    <Frame title={title} titleInfo={titleInfo} description={`${caption}${showFirstToken ? " Solid: total time. Dashed: first token." : ""}${notes ? ` ${notes}` : ""}`} headerActions={headerActions} keepCaption={showFirstToken}>
      <CardContent className="min-h-0 flex-1 p-3 pl-0 pr-8">
        {/* A fixed height on mobile; on desktop the chart takes the height left in its column. */}
        <ChartContainer config={chartConfig} className={`h-[310px] w-full transition-opacity lg:h-full ${stale ? "opacity-60" : ""}`} aria-busy={stale || undefined}>
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={marked} margin={{ left: 5, right: 5, top: 5, bottom: 5 }}>
              <CartesianGrid strokeDasharray="2 2" stroke="var(--border)" opacity={0.4} vertical={false} />
              {timed && range ? (
                <XAxis
                  dataKey="t"
                  type="number"
                  scale="time"
                  domain={[domainFrom, domainTo]}
                  ticks={xTicks}
                  tickFormatter={(value: number) => format(new Date(value), TICK_FORMAT[range])}
                  tickLine={false}
                  axisLine
                  tickMargin={8}
                  minTickGap={16}
                  tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                  interval="preserveStartEnd"
                  stroke="var(--border)"
                />
              ) : (
                <XAxis
                  dataKey="name"
                  tickLine={false}
                  axisLine
                  tickMargin={8}
                  minTickGap={30}
                  tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                  interval="preserveStartEnd"
                  stroke="var(--border)"
                />
              )}
              <YAxis
                tickLine={false}
                axisLine
                tickMargin={8}
                width={64}
                tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                domain={[0, axis.top]}
                ticks={axis.ticks}
                // Non-breaking space: a narrow axis would otherwise wrap "800 ms" onto two lines.
                tickFormatter={(value: number) => formatResponseTime(value).replace(/\.?0+ s$/, " s").replace(" ", "\u00a0")}
                stroke="var(--border)"
              />
              {bands.map((band) => (
                // Purple is the maintenance colour (DESIGN.md).
                <ReferenceArea key={band.x1} x1={band.x1} x2={band.x2} ifOverflow="hidden" fill="var(--type-purple)" fillOpacity={0.14} stroke="none" />
              ))}
              {/* filterNull false: a bucket without a response time still gets a tooltip that says why. */}
              <Tooltip filterNull={false} content={<ResponseTimeTooltip formatValue={formatValue} />} cursor={{ stroke: "var(--primary)", strokeWidth: 1, opacity: 0.3, strokeDasharray: "3 3" }} />
              {showFirstToken && (
                <Line
                  type="monotone"
                  dataKey="firstToken"
                  name="First token"
                  stroke="var(--chart-2)"
                  strokeWidth={1.5}
                  strokeDasharray="5 4"
                  // A value with gaps on both sides draws no segment: give it a dot.
                  dot={(props: { cx?: number; cy?: number; index?: number; payload?: ResponseTimeChartDataPoint }) => {
                    const { cx, cy, index = 0, payload } = props;
                    const isolated = (points[index - 1]?.firstToken ?? null) === null && (points[index + 1]?.firstToken ?? null) === null;
                    if (typeof cx !== "number" || typeof cy !== "number" || typeof payload?.firstToken !== "number" || !isolated) {
                      return <circle key={`ft-${index}`} r={0} />;
                    }
                    return <circle key={`ft-${index}`} cx={cx} cy={cy} r={3} fill="var(--chart-2)" stroke="var(--background)" strokeWidth={1.5} />;
                  }}
                  activeDot={false}
                  connectNulls={false}
                  isAnimationActive={false}
                />
              )}
              <Line
                type="monotone"
                dataKey="time"
                stroke="var(--chart-2)"
                strokeWidth={2}
                isAnimationActive={false}
                connectNulls={false}
                dot={(props: { cx?: number; cy?: number; index?: number; payload?: ResponseTimeChartDataPoint }) => {
                  const { cx, cy, index = 0, payload } = props;
                  if (typeof cx !== "number" || typeof cy !== "number" || !payload || payload.time === null || !dotted(index)) {
                    return <circle key={`dot-${index}`} r={0} />;
                  }
                  return (
                    <circle
                      key={`dot-${index}`}
                      cx={cx}
                      cy={cy}
                      r={3}
                      fill={payload.isUp === false ? "var(--failure)" : "var(--chart-2)"}
                      stroke="var(--background)"
                      strokeWidth={1.5}
                    />
                  );
                }}
                activeDot={{ r: 4, stroke: "var(--chart-2)", strokeWidth: 2, fill: "var(--background)" }}
              />
              {hasMarkers && (
                <Line
                  dataKey="marker"
                  stroke="none"
                  isAnimationActive={false}
                  connectNulls={false}
                  activeDot={false}
                  legendType="none"
                  dot={(props: { cx?: number; cy?: number; index?: number; payload?: { marker: number | null } }) => {
                    const { cx, cy, index = 0, payload } = props;
                    if (typeof cx !== "number" || typeof cy !== "number" || payload?.marker == null) return <circle key={`m-${index}`} r={0} />;
                    return <circle key={`m-${index}`} cx={cx} cy={cy} r={4} fill="var(--failure)" stroke="var(--background)" strokeWidth={1.5} data-testid="failed-marker" />;
                  }}
                />
              )}
            </LineChart>
          </ResponsiveContainer>
        </ChartContainer>
      </CardContent>
    </Frame>
  );
}
