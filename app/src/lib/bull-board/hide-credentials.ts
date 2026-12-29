import type { MonitorConfig } from "@/db/schema";
import { monitorConfigForRead, monitorTargetForRead } from "@/lib/monitor-read-config";

/** A queue dashboard answer as JSON. Monitor jobs and schedules carry the customer's saved login, headers and address codes. */
export function hideMonitorCredentials(body: unknown): unknown {
  return JSON.parse(JSON.stringify(body), (key, value) => {
    if (key === "config" && value && typeof value === "object") return monitorConfigForRead(value as MonitorConfig, false);
    if (key === "target" && typeof value === "string") return monitorTargetForRead(value, false);
    return value;
  });
}
