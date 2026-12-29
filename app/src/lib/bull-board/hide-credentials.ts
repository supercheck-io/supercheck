import type { MonitorConfig } from "@/db/schema";
import { monitorConfigForRead, monitorTargetForRead } from "@/lib/monitor-read-config";

const HIDDEN = "[hidden]";

/** Only the server of an address: a webhook or signed link keeps its secret in the path. Host names and ports stay as they are. */
function origin(target: string): string {
  const shown = monitorTargetForRead(target, false);
  // Parsed first: "https:/host/key" is a valid address too.
  const url = URL.canParse(shown) ? new URL(shown) : null;
  return url && ["http:", "https:"].includes(url.protocol) ? url.origin : shown;
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A test, job or monitor run: its error text can quote the customer's page, script or test output. */
function hideRunErrors(job: Record<string, unknown>) {
  if (!isObject(job.data) || !["testId", "runId", "monitorId"].some((id) => id in (job.data as object))) return job;
  return {
    ...job,
    ...(job.failedReason ? { failedReason: HIDDEN } : {}),
    ...(Array.isArray(job.stacktrace) ? { stacktrace: job.stacktrace.map(() => HIDDEN) } : {}),
    ...(job.returnValue ? { returnValue: JSON.parse(JSON.stringify(job.returnValue), (key, value) => (key === "error" && value ? HIDDEN : value)) } : {}),
  };
}

/**
 * A queue dashboard answer as JSON, without what belongs to customers: saved logins, headers, addresses, scripts,
 * variable values, run errors, and what a monitored site answered. An operator needs ids, times and states here.
 */
export function hideCustomerData(body: unknown): unknown {
  return JSON.parse(JSON.stringify(body), (key, value) => {
    if (key === "script" || key === "testCases") return HIDDEN;
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    if (key === "variables" || key === "secrets") return Object.fromEntries(Object.keys(value).map((name) => [name, HIDDEN]));
    if (key === "sourceFailure" && "message" in value) return { ...value, message: HIDDEN };
    if ("data" in value) return hideRunErrors(value);
    if ("testId" in value && "code" in value) return { ...value, code: HIDDEN };
    if (!("monitorId" in value)) return value;
    return {
      ...value,
      ...("config" in value && { config: monitorConfigForRead(value.config as MonitorConfig, false) }),
      ...(typeof value.target === "string" && { target: origin(value.target) }),
      ...("details" in value && { details: HIDDEN }),
      ...("error" in value && { error: HIDDEN }),
    };
  });
}
