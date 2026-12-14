import { isCloudHosted } from "@/lib/feature-flags";
import { warnDeprecatedEnvOnce } from "@/lib/deprecated-env";

export const CLOUD_STATUS_PAGE_DOMAIN = "supercheck.io";

const LOCAL_STATUS_PAGE_DOMAIN = "localhost";
const LOCALHOST_SUFFIX = ".localhost";
const LOOPBACK_HOSTS = new Set([LOCAL_STATUS_PAGE_DOMAIN, "127.0.0.1", "::1"]);
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/**
 * Normalize a domain-like value into a canonical hostname.
 * Accepts hostnames or URL-like values (e.g. https://example.com:443/path).
 */
export function normalizeStatusPageDomain(
  value: string | undefined
): string | null {
  if (!value) {
    return null;
  }

  const trimmed = value.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }

  const withoutProtocol = trimmed.replace(/^https?:\/\//, "");
  const hostname = withoutProtocol
    .split("/")[0]
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

  return hostname || null;
}

export function isLocalStatusPageHostname(
  hostname: string | null | undefined
): boolean {
  const normalizedHostname = normalizeStatusPageDomain(hostname ?? undefined);

  if (!normalizedHostname) {
    return false;
  }

  return (
    LOOPBACK_HOSTS.has(normalizedHostname) ||
    normalizedHostname.endsWith(LOCALHOST_SUFFIX)
  );
}

/**
 * Returns the effective status page base domain for runtime usage.
 *
 * STATUS_PAGE_DOMAIN wins in every mode (cloud staging uses its own namespace).
 * Unset, cloud falls back to the canonical domain and self-hosted to localhost.
 */
export function getEffectiveStatusPageDomain(): string {
  if (isCloudHosted()) {
    return (
      normalizeStatusPageDomain(process.env.STATUS_PAGE_DOMAIN) ||
      CLOUD_STATUS_PAGE_DOMAIN
    );
  }

  return (
    normalizeStatusPageDomain(process.env.STATUS_PAGE_DOMAIN) ||
    LOCAL_STATUS_PAGE_DOMAIN
  );
}

/**
 * Returns the effective CNAME target shown for custom-domain setup.
 *
 * User-facing configuration is driven by STATUS_PAGE_DOMAIN only.
 * In self-hosted deployments, we derive a stable custom-domain target from it
 * (`cname.STATUS_PAGE_DOMAIN`) when the reserved namespace differs from the
 * main app hostname. This keeps the supported env surface small while matching
 * the DNS layout used by the HTTPS Compose/K8s examples.
 *
 * STATUS_PAGE_CNAME_TARGET remains as a deprecated compatibility fallback (warns once)
 * for deployments that already started using it before this was simplified.
 */
export function getEffectiveStatusPageCnameTarget(): string {
  const compatibilityTarget = normalizeStatusPageDomain(
    process.env.STATUS_PAGE_CNAME_TARGET
  );

  if (compatibilityTarget) {
    warnDeprecatedEnvOnce("STATUS_PAGE_CNAME_TARGET", "STATUS_PAGE_DOMAIN");
    return compatibilityTarget;
  }

  const baseDomain = getEffectiveStatusPageDomain();

  // Cloud: customers CNAME to the Cloudflare for SaaS fallback origin, never to
  // the base domain itself (which serves the marketing site).
  if (isCloudHosted()) {
    return baseDomain.startsWith("cname.") ? baseDomain : `cname.${baseDomain}`;
  }

  if (!isPublicStatusPageHostname(baseDomain)) {
    return baseDomain;
  }

  const appHostname = normalizeStatusPageDomain(
    process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL
  );

  if (
    appHostname === baseDomain ||
    baseDomain.startsWith("cname.") ||
    baseDomain.startsWith("ingress.")
  ) {
    return baseDomain;
  }

  return `cname.${baseDomain}`;
}

/**
 * Extracts the first hostname from a potentially comma-separated header value
 * (e.g. x-forwarded-host in multi-proxy chains) and trims whitespace.
 */
function extractFirstHost(value: string | null | undefined): string | null {
  if (!value) return null;
  const first = value.split(",")[0].trim();
  return first || null;
}

export function getStatusPageRuntimeConfig(
  requestHost?: string | null
): { domain: string; customDomainTarget: string } {
  // Normalize: x-forwarded-host can be comma-separated in proxy chains.
  const normalizedHost = extractFirstHost(requestHost);

  if (isLocalStatusPageHostname(normalizedHost)) {
    return {
      domain: LOCAL_STATUS_PAGE_DOMAIN,
      customDomainTarget: LOCAL_STATUS_PAGE_DOMAIN,
    };
  }

  return {
    domain: getEffectiveStatusPageDomain(),
    customDomainTarget: getEffectiveStatusPageCnameTarget(),
  };
}

/**
 * Returns all CNAME targets accepted during custom-domain verification.
 *
 * The UI should display getEffectiveStatusPageCnameTarget() as the primary
 * value to use. Legacy/self-managed deployments may still rely on the
 * reserved base domain or common prefixed hostnames.
 */
export function getStatusPageDomainVerificationTargets(): string[] {
  const baseDomain = getEffectiveStatusPageDomain();
  const cnameTarget = getEffectiveStatusPageCnameTarget();

  // Cloud serves custom domains only through the Cloudflare for SaaS target; the base domain is the marketing site.
  if (isCloudHosted()) return [cnameTarget];

  const targets = [cnameTarget, baseDomain];

  // Only add prefixed variants when baseDomain is not already prefixed,
  // otherwise we produce nonsensical targets like cname.cname.example.com.
  if (!baseDomain.startsWith("cname.")) {
    targets.push(`cname.${baseDomain}`);
  }
  if (!baseDomain.startsWith("ingress.")) {
    targets.push(`ingress.${baseDomain}`);
  }

  return Array.from(new Set(targets));
}

/**
 * Custom domains require a publicly routable hostname target.
 * Loopback hosts, raw IPs, and single-label names are deployment placeholders,
 * not valid CNAME destinations for internet-facing status pages.
 */
export function isPublicStatusPageHostname(
  hostname: string | null | undefined
): boolean {
  const normalizedHostname = normalizeStatusPageDomain(hostname ?? undefined);

  if (!normalizedHostname) {
    return false;
  }

  if (
    isLocalStatusPageHostname(normalizedHostname) ||
    IPV4_PATTERN.test(normalizedHostname) ||
    normalizedHostname.includes(":") ||
    !normalizedHostname.includes(".")
  ) {
    return false;
  }

  return true;
}

export function getStatusPageCustomDomainConfigError(): string | null {
  const cnameTarget = getEffectiveStatusPageCnameTarget();

  if (isPublicStatusPageHostname(cnameTarget)) {
    return null;
  }

  return `Custom domains require a publicly reachable hostname. Set STATUS_PAGE_DOMAIN to a real DNS hostname instead of ${cnameTarget}.`;
}

/**
 * The status page base domain namespace is reserved for default UUID routes
 * (e.g. <uuid>.supercheck.io). Custom domains must be outside this namespace.
 */
export function isReservedStatusPageHostname(
  hostname: string | null | undefined,
  baseDomain = getEffectiveStatusPageDomain()
): boolean {
  const normalizedHostname = normalizeStatusPageDomain(hostname ?? undefined);
  const normalizedBaseDomain = normalizeStatusPageDomain(baseDomain);

  if (!normalizedHostname || !normalizedBaseDomain) {
    return false;
  }

  return (
    normalizedHostname === normalizedBaseDomain ||
    normalizedHostname.endsWith(`.${normalizedBaseDomain}`)
  );
}

/** The `[hostname]` route segment; a malformed escape gives "" so the lookup 404s instead of throwing. */
export function decodeHostnameParam(raw: string): string {
  try {
    return decodeURIComponent(raw).trim().toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

/** The client-facing host, cleaned the way the proxy cleans it: first forwarded entry, no port, no trailing dot. */
export function requestHostname(headers: { get(name: string): string | null }): string {
  const raw = headers.get("x-forwarded-host")?.split(",")[0].trim() || headers.get("host") || "";
  return raw.replace(/:\d+$/, "").toLowerCase().replace(/\.$/, "");
}
