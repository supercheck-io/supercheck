// Where a run page was opened from, carried as `?from=<internal path>` so Back returns there.

const DEFAULT_BACK = { href: "/runs", label: "Back to runs", crumb: "Runs", crumbHref: "/runs" };

const ORIGINS: Array<{ prefix: string; label: string; listLabel: string; crumb: string }> = [
  { prefix: "/jobs", label: "Back to job", listLabel: "Back to jobs", crumb: "Jobs" },
  { prefix: "/monitors", label: "Back to monitor", listLabel: "Back to monitors", crumb: "Monitors" },
  { prefix: "/playground", label: "Back to test", listLabel: "Back to tests", crumb: "Playground" },
  { prefix: "/tests", label: "Back to test", listLabel: "Back to tests", crumb: "Tests" },
  { prefix: "/incidents", label: "Back to incident", listLabel: "Back to incidents", crumb: "Incidents" },
  { prefix: "/requirements", label: "Back to requirement", listLabel: "Back to requirements", crumb: "Requirements" },
];

/** Accepts only a same-origin relative path ("/x"); anything else (scheme, "//host", backslash, control chars, a run page) is null. */
export function sanitizeFrom(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.length > 512) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  // Backslashes and control characters (tab, newline) are normalised by browsers into "//host".
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, "http://internal.invalid");
    // Dot segments can normalise to "//host" ("/.//host"), which a hard navigation treats as another site.
    if (url.origin !== "http://internal.invalid" || url.pathname.startsWith("//")) return null;
    // A run page is never a Back target (it would chain run to run).
    if (url.pathname.startsWith("/runs/")) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

export function getBackTarget(rawFrom: unknown): typeof DEFAULT_BACK {
  const from = sanitizeFrom(rawFrom);
  if (!from) return DEFAULT_BACK;
  const path = from.split(/[?#]/)[0];
  const origin = ORIGINS.find((o) => path === o.prefix || path.startsWith(`${o.prefix}/`));
  if (origin) return { href: from, label: path === origin.prefix ? origin.listLabel : origin.label, crumb: origin.crumb, crumbHref: origin.prefix };
  if (path === "/runs") return { ...DEFAULT_BACK, href: from };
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
