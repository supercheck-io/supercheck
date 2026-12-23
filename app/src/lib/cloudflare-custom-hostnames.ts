import { and, eq } from "drizzle-orm";
import { db } from "@/utils/db";
import { statusPages } from "@/db/schema";
import { isCloudHosted } from "@/lib/feature-flags";
import { getEffectiveStatusPageDomain } from "@/lib/status-page-domain";

/**
 * Supercheck Cloud serves customer status-page domains through Cloudflare for SaaS:
 * each verified hostname is registered as a "custom hostname" on the status-page zone,
 * so Cloudflare issues its certificate and routes it to the zone's fallback origin.
 * Self-hosted installs never call this; they bring their own TLS.
 */

const API_BASE = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT_MS = 10_000;
const SSL_SETTINGS = { method: "http", type: "dv", settings: { min_tls_version: "1.2" } };
const PAGE_SIZE = 50;
const SWEEP_GRACE_MS = 60 * 60 * 1000;

export type CustomHostnameStatus = {
  /** Cloudflare hostname status: pending, active, moved, blocked, deleted... */
  status: string;
  /** Certificate status: initializing, pending_validation, pending_issuance, active... */
  sslStatus: string | null;
};

export class CloudflareCustomHostnameError extends Error {
  constructor(message: string, readonly httpStatus?: number) {
    super(message);
    this.name = "CloudflareCustomHostnameError";
  }
}

type CloudflareCustomHostname = {
  id: string;
  hostname: string;
  created_at?: string;
  status?: string;
  ssl?: { status?: string } | null;
};

function getToken(): string | null {
  const token = process.env.CLOUDFLARE_SAAS_API_TOKEN?.trim();
  return token ? token : null;
}

/** True when this deployment registers custom domains with Cloudflare for SaaS. */
export function isCloudflareSaasEnabled(): boolean {
  return isCloudHosted() && getToken() !== null;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  if (!token) throw new CloudflareCustomHostnameError("Cloudflare for SaaS is not configured");
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as
    | { success?: boolean; result?: T; errors?: Array<{ code?: number; message?: string }> }
    | null;
  if (!response.ok || !body?.success) {
    // Error text comes from Cloudflare, never contains the token; callers log it and show a generic message.
    const detail = body?.errors?.map((e) => `${e.code ?? ""} ${e.message ?? ""}`.trim()).join("; ");
    throw new CloudflareCustomHostnameError(
      `Cloudflare API ${init.method ?? "GET"} ${path.split("?")[0]} failed (${response.status})${detail ? `: ${detail}` : ""}`,
      response.status
    );
  }
  return body.result as T;
}

let zoneIdPromise: Promise<string> | null = null;

/** The zone that owns STATUS_PAGE_DOMAIN (supercheck.io in production), looked up once per process. */
function getZoneId(): Promise<string> {
  if (!zoneIdPromise) {
    const name = getEffectiveStatusPageDomain();
    zoneIdPromise = (async () => {
      // STATUS_PAGE_DOMAIN may be a subdomain (status.example.com); its zone is the closest enclosing one.
      const labels = name.split(".");
      for (let i = 0; i < labels.length - 1; i++) {
        const candidate = labels.slice(i).join(".");
        const zones = await request<Array<{ id: string }>>(`/zones?name=${encodeURIComponent(candidate)}`);
        if (zones?.[0]?.id) return zones[0].id;
      }
      throw new CloudflareCustomHostnameError(`Cloudflare zone for ${name} not found`);
    })()
      .catch((error) => {
        zoneIdPromise = null; // retry the lookup next time
        throw error;
      });
  }
  return zoneIdPromise;
}

async function findCustomHostname(zoneId: string, hostname: string): Promise<CloudflareCustomHostname | null> {
  const results = await request<CloudflareCustomHostname[]>(
    `/zones/${zoneId}/custom_hostnames?hostname=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}`
  );
  return results.find((entry) => entry.hostname === hostname) ?? null;
}

/** A certificate Cloudflare stopped working on (a timed-out step, expired, removed); only a PATCH restarts it. */
function isStalledSsl(sslStatus: string | null | undefined): boolean {
  return !!sslStatus && (sslStatus.endsWith("_timed_out") || ["expired", "deleted", "inactive", "deactivating"].includes(sslStatus));
}

/** One rule for every caller: serving needs both the hostname and its certificate active. */
export function certificateState(edge: CustomHostnameStatus | null): "active" | "pending" | "missing" {
  if (!edge || ["moved", "blocked", "deleted"].includes(edge.status) || isStalledSsl(edge.sslStatus)) return "missing";
  return edge.status === "active" && edge.sslStatus === "active" ? "active" : "pending";
}

function toStatus(entry: CloudflareCustomHostname): CustomHostnameStatus {
  return { status: entry.status ?? "pending", sslStatus: entry.ssl?.status ?? null };
}

/** Registers the hostname if it is not registered yet. Idempotent. */
export async function ensureCustomHostname(hostname: string): Promise<CustomHostnameStatus> {
  const zoneId = await getZoneId();
  const existing = await findCustomHostname(zoneId, hostname);
  if (existing && (existing.status === "moved" || isStalledSsl(existing.ssl?.status))) {
    // Cloudflare parks a hostname as "moved" when its CNAME pointed away, and stops a certificate that timed out
    // (for example blocked by CAA) or expired; a PATCH restarts validation.
    const restarted = await request<CloudflareCustomHostname>(`/zones/${zoneId}/custom_hostnames/${existing.id}`, {
      method: "PATCH",
      body: JSON.stringify({ ssl: SSL_SETTINGS }),
    });
    return toStatus(restarted);
  }
  if (existing) return toStatus(existing);
  try {
    const created = await request<CloudflareCustomHostname>(`/zones/${zoneId}/custom_hostnames`, {
      method: "POST",
      body: JSON.stringify({ hostname, ssl: SSL_SETTINGS }),
    });
    return toStatus(created);
  } catch (error) {
    // A concurrent verify may have created it first; Cloudflare then rejects the duplicate.
    const raced = await findCustomHostname(zoneId, hostname);
    if (raced) return toStatus(raced);
    throw error;
  }
}

/** Current hostname and certificate status, or null when the hostname is not registered. */
export async function getCustomHostnameStatus(hostname: string): Promise<CustomHostnameStatus | null> {
  const zoneId = await getZoneId();
  const existing = await findCustomHostname(zoneId, hostname);
  return existing ? toStatus(existing) : null;
}

/** Removes the hostname from Cloudflare. Returns false when it was not registered. */
export async function removeCustomHostname(hostname: string): Promise<boolean> {
  const zoneId = await getZoneId();
  const existing = await findCustomHostname(zoneId, hostname);
  if (!existing) return false;
  await request<unknown>(`/zones/${zoneId}/custom_hostnames/${existing.id}`, { method: "DELETE" });
  return true;
}

/**
 * Best-effort cleanup used when a domain is changed, cleared or its page deleted.
 * Call it after the change commits. Skips a hostname that a status page still holds, so a
 * stale caller never removes another page's live domain. Never throws: a failure only
 * leaves an unused hostname behind, which is logged.
 */
export async function removeCustomHostnameQuietly(hostname: string | null | undefined): Promise<void> {
  if (!hostname || !isCloudflareSaasEnabled()) return;
  try {
    const holder = await db.query.statusPages.findFirst({
      where: eq(statusPages.customDomain, hostname),
      columns: { id: true },
    });
    if (holder) return;
    await removeCustomHostname(hostname);
  } catch (error) {
    console.error("Failed to remove Cloudflare custom hostname", {
      hostname,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Only a verified page is served on its domain; a released one keeps the hostname in its settings but not its proof. */
async function isServedHostname(hostname: string): Promise<boolean> {
  const page = await db.query.statusPages.findFirst({
    where: and(eq(statusPages.customDomain, hostname), eq(statusPages.customDomainVerified, true)),
    columns: { id: true },
  });
  return !!page;
}

/**
 * Daily backstop for every best-effort removal and race: deletes custom hostnames that no
 * verified status page serves, created over an hour ago (a verify in flight registers before it saves).
 * The app owns every custom hostname in the status-page zone; never add one by hand there.
 */
export async function sweepOrphanCustomHostnames(): Promise<number> {
  const zoneId = await getZoneId();
  const orphans: CloudflareCustomHostname[] = [];
  for (let page = 1; page <= 200; page++) {
    const batch = await request<CloudflareCustomHostname[]>(
      `/zones/${zoneId}/custom_hostnames?per_page=${PAGE_SIZE}&page=${page}`
    );
    for (const entry of batch) {
      const age = entry.created_at ? Date.now() - Date.parse(entry.created_at) : Infinity;
      if (age < SWEEP_GRACE_MS) continue;
      if (!(await isServedHostname(entry.hostname))) orphans.push(entry);
    }
    if (batch.length < PAGE_SIZE) break;
  }
  let removed = 0;
  for (const entry of orphans) {
    // Listing a large zone takes a while, so a page may have verified this hostname since.
    if (await isServedHostname(entry.hostname)) continue;
    await request<unknown>(`/zones/${zoneId}/custom_hostnames/${entry.id}`, { method: "DELETE" });
    // Verified while the delete was in flight: register it again now, not at the next daily check.
    if (await isServedHostname(entry.hostname)) await ensureCustomHostname(entry.hostname);
    else removed++;
  }
  return removed;
}

/** Test-only: forget the cached zone id. */
export function resetCloudflareZoneCacheForTests(): void {
  zoneIdPromise = null;
}
