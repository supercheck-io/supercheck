import { execFileSync } from "node:child_process";
import { act } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MonitorDetailClient } from "./monitor-detail-client";
import { MONITOR_HISTORY_KEY, MONITOR_PERMISSIONS_KEY, MONITOR_RESULTS_KEY } from "@/hooks/use-monitor-details";
import { LOCATIONS_QUERY_KEY } from "@/hooks/use-locations";
import { MONITOR_TAGS_QUERY_KEY } from "@/hooks/use-tags";
import { MAINTENANCE_QUERY_KEY } from "@/hooks/use-maintenance-windows";
import { MONITOR_WHEN_IT_FAILS_KEY } from "@/hooks/use-monitor-when-it-fails";

jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ projectId: "p1", currentProject: { id: "p1", name: "P", userRole: "project_admin" }, loading: false, error: null }) }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/monitors/m1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/actions/delete-monitor", () => ({ deleteMonitor: jest.fn() }));
jest.mock("@/hooks/use-monitors", () => ({ MONITORS_QUERY_KEY: ["monitors"], MONITOR_QUERY_KEY: ["monitor"] }));
jest.mock("@/hooks/use-dashboard", () => ({ DASHBOARD_QUERY_KEY: ["dashboard"] }));
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => null }));
jest.mock("@/components/monitors/ai-monitor-analyze-button", () => ({ AIMonitorAnalyzeButton: () => null }));
jest.mock("@/components/nav-user", () => ({ NavUser: () => null }));

const MIN = 60_000;
const serverNow = Date.parse("2026-12-03T12:03:59.500Z");

// A process reads its time zone once at start (setting process.env.TZ inside Jest changes nothing), and CI runs in UTC,
// where a zone-dependent server HTML still hydrates cleanly. So the specs below also run in a child Jest in a zone ahead of UTC.
const VIEWER_ZONE = "Asia/Kolkata";
const IN_CHILD = process.env.HYDRATION_ZONE_CHILD === "1";

beforeEach(() => {
  global.fetch = jest.fn(() => new Promise(() => {})) as never;
});
afterEach(() => jest.useRealTimers());

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
const page = (monitor: never, client: QueryClient) => (
  <QueryClientProvider client={client}>
    <MonitorDetailClient monitor={monitor} />
  </QueryClientProvider>
);

/** A cache the browser restored before hydration: the server never has it, so none of it may reach the first render. */
function restoredCache(monitor: { recentResults?: unknown[] }) {
  const client = newClient();
  const rows = monitor.recentResults ?? [];
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const hour = 3_600_000;
  const from = Math.floor(serverNow / hour) * hour - 23 * hour;
  const summary = { totalChecks: 1440, upChecks: 1438, uptimePercentage: 99.86, avgResponseTimeMs: 123, p95ResponseTimeMs: 210 };
  client.setQueryData([...MONITOR_HISTORY_KEY, "m1", "24h", "all", zone], {
    range: "24h", bucketMs: hour, from, to: serverNow, retainedFrom: null, summary,
    buckets: Array.from({ length: 24 }, (_, i) => ({ t: from + i * hour, total: 60, up: 60, avgMs: 120 + i })),
  });
  client.setQueryData([...MONITOR_RESULTS_KEY, "m1", 1, 10, undefined, "all", false], {
    data: rows,
    pagination: { page: 1, limit: 10, total: 1440, totalPages: 144, hasNextPage: true, hasPrevPage: false },
  });
  client.setQueryData([...MONITOR_PERMISSIONS_KEY, "m1"], { userRole: "project_admin", canEdit: true, canDelete: true, canToggle: true });
  client.setQueryData([...LOCATIONS_QUERY_KEY, "metadata"], [{ code: "us-east", name: "US East", flag: "US", region: "us" }]);
  const window = { id: "w1", title: "Deploy", state: "active", scope: "monitors", recurrence: "once", timezone: "Asia/Kolkata", occurrenceStartsAt: iso(serverNow - hour), occurrenceEndsAt: iso(serverNow + hour), targets: [{ type: "monitor", id: "m1" }] };
  client.setQueryData([...MAINTENANCE_QUERY_KEY, "p1", "monitorId=m1&state=active"], [window]);
  client.setQueryData([...MONITOR_TAGS_QUERY_KEY, "p1", "m1"], [{ id: "t1", name: "prod", color: "#336699" }]);
  client.setQueryData([...MONITOR_WHEN_IT_FAILS_KEY, "m1"], { channels: [], services: [{ id: "s1", name: "Checkout service" }], statusPages: [] });
  return client;
}

/** Server HTML at `serverNow`, hydrated `clientDelayMs` later; returns React's recoverable (#418) errors. */
async function hydrateLater(monitor: never, clientDelayMs: number) {
  jest.useFakeTimers({ now: serverNow, advanceTimers: true });
  const html = renderToString(page(monitor, newClient()));
  // The server renders in UTC; any text in the viewer's zone must stay out of the server HTML.
  expect(html).not.toContain(", 17:");
  jest.setSystemTime(serverNow + clientDelayMs);
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);
  const onRecoverableError = jest.fn();
  let root: ReturnType<typeof hydrateRoot> | undefined;
  try {
    await act(async () => {
      root = hydrateRoot(container, page(monitor, restoredCache(monitor as never)), { onRecoverableError });
    });
    // The restored tag shows once hydrated: proves the seeded cache keys match what the page reads.
    expect(container.textContent).toContain("prod");
    expect(container.textContent).toContain("Checkout service");
    return onRecoverableError.mock.calls.map((c) => String(c[0]));
  } finally {
    act(() => root?.unmount());
    container.remove();
  }
}

it("passes in a viewer zone ahead of UTC", () => {
  if (IN_CHILD) return;
  const run = () =>
    execFileSync(process.execPath, [require.resolve("jest/bin/jest"), __filename, "--runInBand", "--coverage=false", "-t", "hydrates"], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: VIEWER_ZONE, HYDRATION_ZONE_CHILD: "1" },
      stdio: "pipe",
    });
  expect(run).not.toThrow();
}, 120_000);

const iso = (ms: number) => new Date(ms).toISOString();
const results = Array.from({ length: 5 }, (_, i) => ({
  id: `r${i}`, monitorId: "m1", checkedAt: iso(serverNow - i * 5 * MIN - 20_000), status: "up", responseTimeMs: 120, isUp: true, isStatusChange: false, location: "us-east",
}));

it("hydrates a website monitor whose certificate crosses a day boundary between render and hydration", async () => {
  const monitor = {
    id: "m1", name: "Site", type: "website", target: "https://example.test", url: "https://example.test", status: "up", active: true, enabled: true,
    frequencyMinutes: 5, createdAt: iso(serverNow - 40 * 86_400_000), lastCheckedAt: results[0].checkedAt, recentResults: results,
    config: { enableSslCheck: true, sslCertificate: { host: "example.test", daysRemaining: 11, validTo: iso(serverNow + 10 * 86_400_000 + 1_000), valid: true } },
  } as never;
  if (IN_CHILD) expect(new Date(serverNow).getHours()).toBe(17);
  expect(await hydrateLater(monitor, 2_000)).toEqual([]);
});

it("hydrates a heartbeat monitor whose last ping crosses a minute between render and hydration", async () => {
  const monitor = {
    id: "m1", name: "Job", type: "heartbeat", target: "", status: "up", active: true, enabled: true, frequencyMinutes: 5,
    createdAt: iso(serverNow - 40 * 86_400_000), recentResults: results,
    heartbeat: { state: "up", lastPingAt: iso(serverNow - 59_000), nextExpectedAt: iso(serverNow + 4 * MIN + 1_000), graceMinutes: 1 },
  } as never;
  if (IN_CHILD) expect(new Date(serverNow).getHours()).toBe(17);
  expect(await hydrateLater(monitor, 2_000)).toEqual([]);
});

it("keeps the up-for and last-checked text out of the server HTML, and hydrates it without a mismatch", async () => {
  const monitor = {
    id: "m1", name: "Api", type: "http_request", target: "https://example.test/health", url: "https://example.test/health", status: "up", active: true, enabled: true,
    frequencyMinutes: 1, createdAt: iso(serverNow - 40 * 86_400_000), lastCheckedAt: iso(serverNow - 59_000), lastStatusChangeAt: iso(serverNow - 3 * 86_400_000 - 4 * 3_600_000), recentResults: results,
    config: { method: "GET", expectedStatusCodes: "200-299", timeoutSeconds: 30, incidentsEnabled: true },
  } as never;
  jest.useFakeTimers({ now: serverNow, advanceTimers: true });
  const html = renderToString(page(monitor, newClient()));
  expect(html).not.toMatch(/for 3d/);
  expect(html).not.toMatch(/\d+s ago/);
  jest.useRealTimers();
  // The client's clock is a minute boundary later than the server's: the "s ago" text must not break hydration.
  expect(await hydrateLater(monitor, 2_000)).toEqual([]);
});

it("hydrates an http monitor with recent results and enabled alerts", async () => {
  const monitor = {
    id: "m1", name: "Api", type: "http_request", target: "https://example.test/health", url: "https://example.test/health", status: "up", active: true, enabled: true,
    frequencyMinutes: 1, createdAt: iso(serverNow - 40 * 86_400_000), lastCheckedAt: results[0].checkedAt, lastStatusChangeAt: iso(serverNow - 3 * 86_400_000 - 4 * 3_600_000), recentResults: results,
    alertConfig: { enabled: true, alertOnFailure: true, alertOnRecovery: true, failureThreshold: 1, recoveryThreshold: 1, customMessage: "" },
    config: { method: "GET", expectedStatusCodes: "200-299", timeoutSeconds: 30, incidentsEnabled: true },
  } as never;
  if (IN_CHILD) expect(new Date(serverNow).getHours()).toBe(17);
  expect(await hydrateLater(monitor, 2_000)).toEqual([]);
});
