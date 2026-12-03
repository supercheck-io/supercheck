"use client";

import * as React from "react";
import { Line, LineChart, CartesianGrid, XAxis, YAxis, ResponsiveContainer, Tooltip } from "recharts";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartConfig, ChartContainer } from "@/components/ui/chart";

const chartConfig = {
  time: {
    label: "Response Time (ms)",
    color: "var(--chart-2)",
  },
} satisfies ChartConfig;

export interface ResponseTimeChartDataPoint {
  name: string;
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
  /** Card title; a heartbeat calls it "Run duration". */
  title?: string;
  /** Line under the title. */
  description?: string;
  /** Replaces the default empty-state copy (a heartbeat has no duration until /start is called). */
  empty?: { description?: string; heading: string; hint: string };
  /** Controls at the right of the card header. */
  headerActions?: React.ReactNode;
  loading?: boolean;
  /** Older data shown while the next range loads. */
  stale?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex items-center justify-between">
    <span className="text-muted-foreground">{label}</span>
    <span className="ml-3 text-right font-medium tabular-nums">{children}</span>
  </div>
);

export const ResponseTimeTooltip = ({ active, payload, label }: { active?: boolean; payload?: Array<{ payload: ResponseTimeChartDataPoint }>; label?: string }) => {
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
        <Row label={bucket ? "Average" : "Response"}>{data.time !== null ? `${data.time} ms` : bucket && data.up ? "No latency recorded" : bucket && data.total ? "No up checks" : "N/A"}</Row>
        {typeof data.firstToken === "number" && <Row label="First token">{Math.round(data.firstToken)} ms</Row>}
        {bucket && <Row label="Checks up">{data.total ? `${data.up} of ${data.total}` : "None"}</Row>}
      </div>
    </div>
  );
};

function Frame({ title, description, headerActions, keepCaption = false, children }: { title: string; description?: React.ReactNode; headerActions?: React.ReactNode; keepCaption?: boolean; children: React.ReactNode }) {
  return (
    <Card className="flex h-full min-h-[335px] flex-col shadow-sm lg:min-h-0">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 p-4 pb-2">
        <div className="min-w-0">
          <CardTitle className="text-base font-semibold">{title}</CardTitle>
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
  title = "Response Time",
  description,
  empty,
  headerActions,
  loading = false,
  stale = false,
  error,
  onRetry,
}: ResponseTimeBarChartProps) {
  const points = React.useMemo(
    () => (Array.isArray(data) ? data.filter((p) => p && typeof p.name === "string" && (p.time === null || (typeof p.time === "number" && p.time >= 0))) : []),
    [data],
  );
  const times = points.map((p) => p.time).filter((t): t is number => t !== null);
  const caption = description ?? "Response times in milliseconds.";

  if (error && times.length === 0) {
    return (
      <Frame title={title} description={caption} headerActions={headerActions}>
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
      <Frame title={title} description={caption} headerActions={headerActions}>
        <CardContent className="flex-1 p-4 pt-0">
          <Skeleton className="h-[280px] w-full lg:h-full" role="status" aria-label="Loading response times" />
        </CardContent>
      </Frame>
    );
  }
  if (times.length === 0) {
    return (
      <Frame title={title} description={empty?.description ?? caption} headerActions={headerActions}>
        <CardContent className="flex flex-1 items-center justify-center">
          <div className="py-6 text-center">
            <p className="font-medium text-muted-foreground">{empty?.heading ?? "No response data"}</p>
            <p className="mt-1 text-sm text-muted-foreground">{empty?.hint ?? "Response times will appear here after the first successful check."}</p>
          </div>
        </CardContent>
      </Frame>
    );
  }

  const minValue = Math.min(...times);
  const maxValue = Math.max(...times);
  const padding = Math.max(10, (maxValue - minValue) * 0.1);
  // Start from 0 only when the fastest response is close to it.
  const yAxisDomain = [minValue < 20 ? 0 : Math.max(0, minValue - padding), maxValue + padding];
  // A point with gaps on both sides draws no line segment, so it gets a dot; short series dot every point, and a
  // failed run (heartbeat) always keeps its red dot.
  const dotted = (i: number) =>
    points.length <= 40 || points[i]?.isUp === false || ((points[i - 1]?.time ?? null) === null && (points[i + 1]?.time ?? null) === null);

  return (
    <Frame title={title} description={showFirstToken ? `${caption} Solid: total time. Dashed: first token.` : caption} headerActions={headerActions} keepCaption={showFirstToken}>
      <CardContent className="min-h-0 flex-1 p-3 pl-0 pr-8">
        {/* A fixed height on mobile; on desktop the chart takes the height left in its column. */}
        <ChartContainer config={chartConfig} className={`h-[310px] w-full transition-opacity lg:h-full ${stale ? "opacity-60" : ""}`} aria-busy={stale || undefined}>
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points} margin={{ left: 5, right: 5, top: 5, bottom: 5 }}>
              <CartesianGrid strokeDasharray="2 2" stroke="var(--border)" opacity={0.4} vertical={false} />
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
              <YAxis
                tickLine={false}
                axisLine
                tickMargin={8}
                tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                domain={yAxisDomain}
                tickFormatter={(value) => `${Math.round(value)}ms`}
                stroke="var(--border)"
              />
              {/* filterNull false: a bucket without a response time still gets a tooltip that says why. */}
              <Tooltip filterNull={false} content={<ResponseTimeTooltip />} cursor={{ stroke: "var(--primary)", strokeWidth: 1, opacity: 0.3, strokeDasharray: "3 3" }} />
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
            </LineChart>
          </ResponsiveContainer>
        </ChartContainer>
      </CardContent>
    </Frame>
  );
}
