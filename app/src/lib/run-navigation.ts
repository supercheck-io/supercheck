// Where a run page was opened from, carried as `?from=<internal path>` so Back returns there.

const DEFAULT_BACK = { href: "/runs", label: "Back to runs", crumb: "Runs", crumbHref: "/runs" };

const ORIGINS: Array<{ prefix: string; label: string; crumb: string }> = [
  { prefix: "/jobs", label: "Back to job", crumb: "Jobs" },
  { prefix: "/monitors", label: "Back to monitor", crumb: "Monitors" },
  { prefix: "/playground", label: "Back to test", crumb: "Playground" },
  { prefix: "/tests", label: "Back to test", crumb: "Tests" },
  { prefix: "/incidents", label: "Back to incident", crumb: "Incidents" },
  { prefix: "/requirements", label: "Back to requirement", crumb: "Requirements" },
];

/** Accepts only a same-origin relative path ("/x"); anything else (scheme, "//host", backslash, control chars) is null. */
export function sanitizeFrom(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.length > 512) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  // Backslashes and control characters (tab, newline) are normalised by browsers into "//host".
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    if (new URL(value, "http://internal.invalid").origin !== "http://internal.invalid") return null;
  } catch {
    return null;
  }
  return value;
}

export function getBackTarget(rawFrom: unknown): typeof DEFAULT_BACK {
  const from = sanitizeFrom(rawFrom);
  if (!from) return DEFAULT_BACK;
  const path = from.split(/[?#]/)[0];
  const origin = ORIGINS.find((o) => path === o.prefix || path.startsWith(`${o.prefix}/`));
  if (origin) return { href: from, label: origin.label, crumb: origin.crumb, crumbHref: origin.prefix };
  if (path === "/runs" || path.startsWith("/runs/")) return { ...DEFAULT_BACK, href: from };
  return { ...DEFAULT_BACK, href: from, label: "Back" };
}

/** Link to a run; `from` is the internal path of the page it is opened from (omit on the Runs list). */
export function runHref(runId: string, from?: string | null): string {
  const safe = sanitizeFrom(from);
  return safe ? `/runs/${runId}?from=${encodeURIComponent(safe)}` : `/runs/${runId}`;
}

/** For click handlers: the current page, unless it is already under /runs. */
export function currentPageFrom(): string | null {
  if (typeof window === "undefined") return null;
  const { pathname, search } = window.location;
  return pathname === "/runs" || pathname.startsWith("/runs/") ? null : pathname + search;
}
