import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatResponseTime } from "@/lib/format-response-time";
import { formatUptime } from "@/lib/format-uptime";
import type { DayBar } from "@/lib/monitor-day";
import { cn } from "@/lib/utils";
import { formatSince } from "./monitor-detail-format";
import type { Monitor } from "./schema";

// The colours and words of Availability Overview. An hour without checks is a short tick, so it never reads as down.
const BARS: Record<DayBar, { label: string; className: string }> = {
  up: { label: "up", className: "h-full bg-success" },
  partial: { label: "some failed", className: "h-full bg-warning" },
  down: { label: "down", className: "h-full bg-failure" },
  maintenance: { label: "maintenance", className: "h-full bg-type-purple" },
  none: { label: "no checks", className: "h-1 bg-muted-foreground/60" },
};

// Two lines of 32px in all: a taller cell would grow the 53px row.
const CELL = "flex h-8 w-[112px] flex-col justify-between";

function downSince({ lastStatusChangeAt }: Monitor): string {
  return lastStatusChangeAt ? `Down since ${formatSince(new Date(lastStatusChangeAt), Date.now())}` : "Down";
}

function caption(monitor: Monitor, status: unknown): string {
  const { last24h, lastCheckAt, heartbeat } = monitor;
  if (status === "paused") return "Paused";
  // An earlier day shows its date only, to fit the column; the details hold the time too.
  if (status === "down") return downSince(monitor).split(",")[0];
  if (last24h && last24h.uptime !== null) return `${formatUptime(last24h.uptime)} up`;
  return lastCheckAt || heartbeat?.lastPingAt ? "No checks" : "No checks yet";
}

/** The last 24 hours of a monitor: one bar per hour, the uptime under them, and the counts on hover and focus. */
export function Last24hCell({ monitor, status }: { monitor: Monitor; status: unknown }) {
  const day = monitor.last24h;
  if (day === undefined) {
    return (
      <div className={CELL}>
        <Skeleton className="h-3.5 w-[95px] rounded-sm" />
        <Skeleton className="h-3 w-16 rounded-sm" />
        <span className="sr-only">Loading the last 24 hours</span>
      </div>
    );
  }
  if (day === null) {
    const reason = "The last 24 hours could not be loaded";
    return (
      <div className={cn(CELL, "justify-center text-sm text-muted-foreground")} title={reason}>
        <span aria-hidden="true">—</span>
        <span className="sr-only">{reason}</span>
      </div>
    );
  }

  const hours = (Object.keys(BARS) as DayBar[])
    .map((bar) => ({ bar, count: day.bars.filter((b) => b === bar).length }))
    .filter(({ count }) => count > 0)
    .map(({ bar, count }) => `${count} ${BARS[bar].label}`);
  const maintenanceOnly = day.checks === 0 && day.bars.includes("maintenance");
  const details = [
    status === "down" && monitor.lastStatusChangeAt && downSince(monitor),
    day.uptime === null ? (maintenanceOnly ? "In maintenance, no checks counted" : "No checks in the last 24 hours") : `${formatUptime(day.uptime)} uptime in the last 24 hours`,
    day.checks > 0 && `${day.failed.toLocaleString("en-US")} of ${day.checks.toLocaleString("en-US")} checks failed`,
    // A heartbeat's time is how long the job ran; without a counted check, the average is of checks during maintenance.
    day.checks > 0 && monitor.type !== "heartbeat" && day.avgResponseMs !== null && `Average response ${formatResponseTime(day.avgResponseMs)}`,
    (day.checks > 0 || maintenanceOnly) && `Hours: ${hours.join(", ")}`,
  ].filter((line): line is string => Boolean(line));

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A tab stop like clipped text in this table, so the counts open from the keyboard too; a click opens the row. */}
        <div tabIndex={0} className={cn(CELL, "rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring")}>
          <div aria-hidden="true" className="flex h-3.5 items-end gap-px">
            {day.bars.map((bar, index) => (
              <span key={index} data-bar={bar} className={cn("w-[3px] rounded-[1px]", BARS[bar].className)} />
            ))}
          </div>
          <span className={cn("truncate text-[11px] leading-4", status === "down" ? "text-failure" : "text-muted-foreground")}>
            {caption(monitor, status)}
          </span>
          <span className="sr-only">{details.join(". ")}.</span>
        </div>
      </TooltipTrigger>
      <TooltipContent className="space-y-0.5">
        {details.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}
