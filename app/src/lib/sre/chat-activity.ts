/** What Copilot looked up for a reply: one row per tool call, safe to store and show (labels, a few filters, counts; never results). */
export const SRE_ACTIVITY_ATTACHMENT = "tool_activity";
const MAX_ROWS = 20;

export type SreToolActivityStatus = "running" | "stopped" | "done" | "forbidden" | "not_found" | "error";
export type SreToolActivity = {
  /** The list has more rows than the reply read (paged or trimmed). */
  more?: boolean;
  /** What was looked up, for example "Runs" or "Monitor". */
  label: string;
  /** The filters that shaped the lookup, for example "failed · since 2026-12-03 05:00". */
  detail?: string;
  status: SreToolActivityStatus;
  /** Items a list returned. */
  count?: number;
};

// [plural noun, singular noun]; the noun is what the row and the summary name.
const NOUNS: Record<string, [string, string]> = {
  list_tests: ["tests", "test"],
  get_test: ["tests", "test"],
  list_jobs: ["jobs", "job"],
  get_job: ["jobs", "job"],
  list_runs: ["runs", "run"],
  get_run: ["runs", "run"],
  list_monitors: ["monitors", "monitor"],
  get_monitor: ["monitors", "monitor"],
  listMonitorStatus: ["monitors", "monitor"],
  list_incidents: ["incidents", "incident"],
  get_incident: ["incidents", "incident"],
  getIncident: ["incidents", "incident"],
  get_incident_timeline: ["timeline events", "timeline event"],
  list_notification_channels: ["notification channels", "notification channel"],
  get_incident_policy: ["alert policies", "alert policy"],
  list_maintenance_windows: ["maintenance windows", "maintenance window"],
  get_maintenance_window: ["maintenance windows", "maintenance window"],
  list_requirements: ["requirements", "requirement"],
  get_requirement: ["requirements", "requirement"],
  list_status_pages: ["status pages", "status page"],
  get_status_page: ["status pages", "status page"],
  list_services: ["services", "service"],
  get_service: ["services", "service"],
  list_variables: ["variables", "variable"],
  list_investigations: ["investigations", "investigation"],
  get_investigation: ["investigations", "investigation"],
  listNativeEvidence: ["evidence items", "evidence item"],
  listConnectorEvidence: ["evidence items", "evidence item"],
  findSimilarIncidents: ["similar incidents", "similar incident"],
  listIncidentConnectors: ["integrations", "integration"],
  searchLiveConnectorEvidence: ["live source results", "live source result"],
  callMcpTool: ["live source results", "live source result"],
  listDiagnosticQueries: ["saved queries", "saved query"],
  executeDiagnosticQuery: ["query results", "query result"],
};

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const nounsFor = (tool: string): [string, string] => NOUNS[tool] ?? ["other lookups", "other lookup"];

/** The label a lookup shows while it runs ("Looking up runs…") and while the answer is written from it ("Reading runs…"). */
export function toolProgressLabel(tool: string, finished = false) {
  if (tool.startsWith("propose_")) return "Preparing an action for you to confirm…";
  return `${finished ? "Reading" : "Looking up"} ${NOUNS[tool]?.[0] ?? "data"}…`;
}

// Only these arguments are shown or stored, each clipped: filters a user recognises. `search` is model-written, so a
// failed call (whose input was never validated) drops it.
const SHOWN_ARGS = ["status", "severity", "state", "search", "number", "since", "until"] as const;
function detailFrom(args: unknown, failed: boolean): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  const parts = SHOWN_ARGS.flatMap((key) => {
    if (failed && key === "search") return [];
    const value = record[key];
    if (typeof value !== "string" && typeof value !== "number") return [];
    const text = String(value).slice(0, 40);
    if (key === "number") return [`#${text}`];
    if (key === "since" || key === "until") return [`${key} ${text.replace("T", " ").slice(0, 16)}`];
    if (key === "search") return [`“${text}”`];
    return [text.replace(/_/g, " ")];
  });
  return parts.length ? parts.join(" · ") : undefined;
}

function statusFrom(output: unknown, failed: boolean): SreToolActivityStatus {
  if (failed) return "error";
  if (output === undefined) return "running";
  const code = output && typeof output === "object" ? (output as Record<string, unknown>).code : undefined;
  if (code === "forbidden") return "forbidden";
  if (code === "not_found") return "not_found";
  if (typeof code === "string" && (output as Record<string, unknown>).message) return "error";
  return "done";
}

function countFrom(tool: string, output: unknown): number | undefined {
  if (!output || typeof output !== "object" || !tool.startsWith("list")) return undefined;
  const record = output as Record<string, unknown>;
  if (tool === "listMonitorStatus" && typeof record.total === "number") return record.total;
  // The list named by the tool (list_runs → runs); a lone array otherwise. With several and no match, show no count.
  const norm = (value: string) => value.replace(/[_\s]/g, "").toLowerCase();
  const noun = norm(tool.replace(/^list_?/i, ""));
  const arrays = Object.entries(record).filter(([, value]) => Array.isArray(value)) as Array<[string, unknown[]]>;
  const named = arrays.find(([key]) => noun.endsWith(norm(key)));
  const list = named ?? (arrays.length === 1 ? arrays[0] : undefined);
  return list ? list[1].length : undefined;
}

function hasMore(output: unknown) {
  if (!output || typeof output !== "object") return false;
  const record = output as Record<string, unknown>;
  return typeof record.nextCursor === "string" || record.truncated === true;
}

/** Rows of a reply that stopped: a call still running then will never finish, so it reads as stopped. */
export function settleToolActivity(rows: SreToolActivity[], replyRunning: boolean): SreToolActivity[] {
  return replyRunning ? rows : rows.map((row) => (row.status === "running" ? { ...row, status: "stopped" } : row));
}

/**
 * Activity rows from a reply's parts. Reads both shapes: AI SDK UI parts on the server
 * (`tool-<name>` / `dynamic-tool` with `state` and `output`) and assistant-ui parts in the browser
 * (`tool-call` with `toolName` and `result`).
 */
export function extractToolActivity(parts: unknown): SreToolActivity[] {
  if (!Array.isArray(parts)) return [];
  const rows: SreToolActivity[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const record = part as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    let tool: string | undefined;
    if (type === "tool-call" || type === "dynamic-tool") tool = typeof record.toolName === "string" ? record.toolName : undefined;
    else if (type.startsWith("tool-")) tool = type.slice(5);
    // Proposals show as their own confirmation card, not as a lookup.
    if (!tool || tool.startsWith("propose_")) continue;
    const output = record.output ?? record.result;
    const failed = record.state === "output-error" || record.isError === true;
    const done = record.state === "output-available" || record.state === "output-error" || record.result !== undefined;
    const status = statusFrom(done ? output ?? {} : undefined, failed);
    const [plural, singular] = nounsFor(tool);
    const isList = tool.startsWith("list") || tool.startsWith("search") || tool.startsWith("find");
    rows.push({
      label: capitalize(isList ? plural : singular),
      detail: detailFrom(record.input ?? record.args, status === "error"),
      status,
      count: status === "done" ? countFrom(tool, output) : undefined,
      ...(status === "done" && hasMore(output) ? { more: true } : {}),
    });
  }
  return rows.slice(0, MAX_ROWS);
}

/** "Looked up runs, monitor · 1 could not be read": what was read, once each, in the order Copilot read it. */
export function summarizeToolActivity(rows: SreToolActivity[]): string {
  if (!rows.length) return "";
  const labels = [...new Set(rows.map((row) => row.label.toLowerCase()))];
  const blocked = rows.filter((row) => row.status === "forbidden" || row.status === "error").length;
  return `Looked up ${labels.join(", ")}${blocked ? ` · ${blocked} could not be read` : ""}`;
}

/** Validated rows from untrusted JSON (a stored attachment, or message metadata). */
export function parseToolActivity(value: unknown): SreToolActivity[] {
  if (!Array.isArray(value)) return [];
  const statuses = new Set<SreToolActivityStatus>(["done", "forbidden", "not_found", "error"]);
  return value
    .flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const record = item as Record<string, unknown>;
      if (typeof record.label !== "string" || !statuses.has(record.status as SreToolActivityStatus)) return [];
      return [{
        label: record.label.slice(0, 60),
        status: record.status as SreToolActivityStatus,
        ...(typeof record.detail === "string" ? { detail: record.detail.slice(0, 120) } : {}),
        ...(typeof record.count === "number" && Number.isFinite(record.count) ? { count: record.count } : {}),
        ...(record.more === true ? { more: true } : {}),
      }];
    })
    .slice(0, MAX_ROWS);
}

export function toolActivityFromAttachments(attachments: Record<string, unknown>[] | null | undefined): SreToolActivity[] {
  return parseToolActivity(attachments?.find((item) => item.type === SRE_ACTIVITY_ATTACHMENT)?.items);
}
