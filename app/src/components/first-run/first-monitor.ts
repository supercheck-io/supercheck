import { newMonitorFailureThreshold } from "@/lib/alert-thresholds";
import { track } from "@/lib/analytics/track";
import { FIRST_MONITOR_KEY } from "@/lib/first-run/types";
import { PROJECT_HEADER } from "@/lib/project-header";
import { stripUrl } from "@/lib/setup/draft-schema";
import type { SetupResponse } from "@/lib/setup/types";
import { fetchProjectSetup, updateProjectSetup } from "@/hooks/use-project-setup";

/** What the page needs to know about the monitor it made. */
export interface WatchedSite {
  id: string;
  url: string;
}

/** Shown under the address or email field, or above the button. */
export class FieldError extends Error {
  constructor(message: string, readonly field: "url" | "email" | "form" = "form") {
    super(message);
  }
}

export const siteHost = (url: string) => new URL(url).host.replace(/^www\./i, "");

/** "example.com" and "https://example.com/?utm=1" both become a clean https address; null when it is not one. */
export function normalizeAddress(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const url = stripUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  // A name without a dot is a typo for almost everyone; an intranet name can be written with http://.
  return url && (/^[a-z]+:\/\//i.test(text) || new URL(url).hostname.includes(".")) ? url : null;
}

type Body = { error?: string; message?: string; details?: unknown; retryAfter?: number } & Record<string, unknown>;

/** `projectId` goes along as the expected project: the server answers 409 when another tab switched projects. */
async function call(projectId: string, url: string, method = "GET", body?: unknown) {
  const res = await fetch(url, {
    method,
    cache: "no-store",
    headers: { [PROJECT_HEADER]: projectId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch(() => {
    throw new FieldError("Could not reach Supercheck. Check your connection and try again.");
  });
  return { ok: res.ok, status: res.status, retryAfter: Number(res.headers?.get("Retry-After")) || 0, data: (await res.json().catch(() => ({}))) as Body };
}

function reason({ status, retryAfter, data }: Awaited<ReturnType<typeof call>>, fallback: string): string {
  if (status === 429) return `Too many tries. Wait ${retryAfter || 60} seconds, then try again.`;
  return [data.error ?? data.message ?? fallback, typeof data.details === "string" ? data.details : ""].filter(Boolean).join(": ");
}

async function checkAddress(projectId: string, url: string) {
  const res = await call(projectId, `/api/projects/${projectId}/setup/address`, "POST", { url });
  if (!res.ok) throw new FieldError(reason(res, "Could not check this address. Try again."), res.status === 422 ? "url" : "form");
}

const monitorName = (url: string) => {
  const path = new URL(url).pathname.replace(/\/$/, "");
  return `${siteHost(url)}${path}${path ? "" : " website"}`.slice(0, 255);
};
const siteConfig = (url: string) => ({ enableSslCheck: url.startsWith("https:") });

type Row = { id: string; type: string; target?: string; createdByUserId?: string | null; isEnabled?: boolean; config?: { emails?: string } | null };
/** An answer that is no list is an error: read as an empty one, it would add a second channel. */
function asRows(data: unknown): Row[] {
  const rows = Array.isArray(data) ? data : (data as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) throw new FieldError("Could not read this project. Try again.");
  return rows;
}

/** The id of the channel that mails this address, made when there is none. */
export async function emailChannel(projectId: string, email: string): Promise<string> {
  const name = `Email – ${email}`.slice(0, 100);
  // A second try after a failure finds the channel of the first one. Matched by who gets the mail: a name can be edited.
  const list = await call(projectId, "/api/notification-providers");
  if (!list.ok) throw new FieldError(reason(list, "Could not read the alert channels. Try again."));
  const existing = asRows(list.data).find((row) => row.type === "email" && row.isEnabled && row.config?.emails?.toLowerCase() === email.toLowerCase());
  if (existing) return existing.id;
  const res = await call(projectId, "/api/notification-providers", "POST", { name, type: "email", config: { name, emails: email } });
  if (!res.ok) throw new FieldError(reason(res, "Could not save this email address. Try again."), res.status === 400 ? "email" : "form");
  return res.data.id as string;
}

/** Records the monitor as this project's first one and closes setup. A lost write only hides the next steps, so it never fails the form. */
async function finishSetup(projectId: string, lockToken: string, setup: SetupResponse, site: WatchedSite) {
  let state = setup.state;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await updateProjectSetup(projectId, {
        expectedUpdatedAt: state.updatedAt,
        lockToken,
        status: "completed",
        draft: { ...state.draft, app: { ...state.draft.app, url: site.url }, created: { ...state.draft.created, [FIRST_MONITOR_KEY]: site.id } },
      });
      return;
    } catch (error) {
      const fresh = (error as { body?: { state?: SetupResponse["state"] } }).body?.state;
      if (fresh) state = fresh;
    }
  }
}

async function readSetup(projectId: string): Promise<SetupResponse> {
  return fetchProjectSetup(projectId).catch(() => {
    throw new FieldError("Could not read this project. Try again.");
  });
}

/**
 * Creates the first monitor, which starts its first check. Everything that can refuse the form is asked before
 * anything is saved. Null when the project already has something in it: someone else finished setup.
 */
export async function startWatching(opts: {
  projectId: string;
  url: string;
  email: string;
  lockToken: string;
  userId: string | undefined;
  /** Whether this page has asked for the monitor before: the answer to that try can get lost after the monitor was made. */
  tried: { current: boolean };
  /** Claims the setup lock again; false when someone else holds it now. */
  holdLock: () => Promise<boolean>;
  /** Saves the answer to setup emails, once the form is known to be good. */
  saveChoice: () => Promise<void>;
}): Promise<WatchedSite | null> {
  const { projectId, url, email } = opts;
  if (!(await opts.holdLock())) throw new FieldError("Someone else is setting up this project now.");
  await checkAddress(projectId, url);
  /** The monitor of this person's earlier try. Someone else's is left alone, also when it watches the same address. */
  const fromEarlierTry = async (current: SetupResponse): Promise<WatchedSite | null> => {
    if (!opts.tried.current || !opts.userId) return null;
    const list = await call(projectId, "/api/monitors?limit=100");
    if (!list.ok) throw new FieldError(reason(list, "Could not read this project. Try again."));
    const own = asRows(list.data).find((row) => row.type === "website" && row.target === url && row.createdByUserId === opts.userId);
    if (!own) return null;
    await finishSetup(projectId, opts.lockToken, current, { id: own.id, url });
    return { id: own.id, url };
  };
  const setup = await readSetup(projectId);
  if (!setup.projectEmpty) return fromEarlierTry(setup);
  if (setup.monitorsRemaining === 0) throw new FieldError("Your plan has no room for another monitor. Remove one in another project, or change your plan.");
  await opts.saveChoice();
  const channel = await emailChannel(projectId, email);
  const ssl = siteConfig(url);
  opts.tried.current = true;
  const res = await call(projectId, "/api/monitors", "POST", {
    // Refused when someone filled the project since it was read above.
    onlyInEmptyProject: true,
    name: monitorName(url),
    type: "website",
    target: url,
    frequencyMinutes: Math.max(5, setup.minIntervalMinutes),
    config: ssl,
    alertConfig: {
      enabled: true,
      notificationProviders: [channel],
      alertOnFailure: true,
      alertOnRecovery: true,
      alertOnSslExpiration: ssl.enableSslCheck,
      failureThreshold: newMonitorFailureThreshold("website"),
      recoveryThreshold: 1,
      // Sending alertConfig turns off the server's incident defaults, and the next screen promises an incident.
      incidentEnabled: true,
      incidentSeverity: "sev2",
      autoResolveIncident: true,
    },
  });
  if (res.status === 409) {
    const now = await readSetup(projectId);
    if (!now.projectEmpty) return fromEarlierTry(now);
  }
  if (!res.ok) throw new FieldError(reason(res, "Could not start watching. Try again."));
  void track("check_created", { kind: "monitor" });
  const site = { id: res.data.id as string, url };
  await finishSetup(projectId, opts.lockToken, setup, site);
  return site;
}

/** Saves a change to the monitor, which starts a check by itself. Returns when it was saved: checks from before that do not count. */
async function save(projectId: string, site: WatchedSite, change: object, fallback: string): Promise<number> {
  const res = await call(projectId, `/api/monitors/${site.id}`, "PATCH", change);
  if (!res.ok) throw new FieldError(reason(res, fallback));
  return Date.parse(res.data.updatedAt as string);
}

/** Points the same monitor at another address. */
export async function changeAddress(projectId: string, site: WatchedSite, url: string): Promise<number> {
  await checkAddress(projectId, url);
  const ssl = siteConfig(url);
  return save(projectId, site, { name: monitorName(url), target: url, config: ssl, alertConfig: { alertOnSslExpiration: ssl.enableSslCheck } }, "Could not change the address. Try again.");
}

/** Counts this answer as working from now on. */
export async function acceptStatus(projectId: string, site: WatchedSite, code: number): Promise<number> {
  return save(projectId, site, { config: { expectedStatusCodes: `200-299,${code}` } }, "Could not save this. Try again.");
}

/** Starts a check now. Returns when it was asked for, or the seconds to wait when the monitor was checked a moment ago. */
export async function checkNow(projectId: string, site: WatchedSite): Promise<{ wait: number } | { since: number }> {
  const res = await call(projectId, `/api/monitors/${site.id}/check`, "POST");
  if (res.status === 429) return { wait: res.retryAfter || 30 };
  if (!res.ok) throw new FieldError(reason(res, "Could not start the check. Try again."));
  return { since: Date.parse(res.data.requestedAt as string) };
}

export interface CheckResult {
  id: string;
  /** Results of one check from several locations share this. */
  executionGroupId?: string | null;
  checkedAt: string;
  isUp: boolean;
  responseTimeMs: number | null;
  details?: { statusCode?: number; errorMessage?: string; startedAtMs?: number; sslCertificate?: { valid?: boolean; validTo?: string } } | null;
}

/** Results of one check from several locations count as the same check. */
const keyOf = (row: CheckResult) => row.executionGroupId ?? row.id;

/** The last check that all locations together decided, with the result that shows why. Null without one, or when it could not be read. */
export async function lastVerdict(projectId: string, site: WatchedSite): Promise<{ key: string; startedAt: number; result: CheckResult } | null> {
  const res = await call(projectId, `/api/monitors/${site.id}`);
  if (!res.ok) return null;
  const { status, lastCheckAt, recentResults: rows = [] } = res.data as { status?: string; lastCheckAt?: string | null; recentResults?: CheckResult[] };
  // The worker writes the combined verdict to the monitor, stamped with the time of the check it is about.
  const decided = rows.find((row) => row.checkedAt === lastCheckAt);
  if (!decided || (status !== "up" && status !== "down")) return null;
  const isUp = status === "up";
  const group = rows.filter((row) => keyOf(row) === keyOf(decided));
  const agreeing = group.filter((row) => row.isUp === isUp);
  const shown = agreeing.find((row) => (isUp ? row.responseTimeMs !== null : row.details?.statusCode)) ?? agreeing[0] ?? decided;
  return {
    key: keyOf(decided),
    startedAt: Math.min(...group.map((row) => row.details?.startedAtMs ?? Date.parse(row.checkedAt))),
    result: { ...shown, isUp },
  };
}

/** Answers that mean "you may not come in" rather than "this is broken": sign-in, blocked, too many requests. */
const REFUSED = new Set([401, 403, 429]);

export type Outcome = { kind: "up"; ms: number | null } | { kind: "refused" | "error"; code: number } | { kind: "unreachable"; reason: string | null };

export function outcomeOf(result: CheckResult): Outcome {
  if (result.isUp) return { kind: "up", ms: result.responseTimeMs };
  const code = result.details?.statusCode;
  if (code && REFUSED.has(code)) return { kind: "refused", code };
  // A bad certificate can come with a 200, so only a real error code counts as "answered with an error".
  if (code && code >= 300) return { kind: "error", code };
  return { kind: "unreachable", reason: result.details?.errorMessage ?? null };
}
