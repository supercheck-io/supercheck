import { execFileSync } from "node:child_process";
import { act } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { MonitorDetailClient } from "./monitor-detail-client";

jest.mock("./monitor-tags-field", () => ({ MonitorTagList: () => null }));
jest.mock("@/components/sre/incidents/new-incident-action", () => ({ NewIncidentAction: () => null }));
jest.mock("@/components/maintenance/maintenance-windows-panel", () => ({
  MonitorMaintenanceBar: () => null,
  ServiceMaintenanceAction: () => null,
  maintenanceEndLabel: (end: Date) => end.toISOString(),
}));
jest.mock("@/hooks/use-maintenance-windows", () => ({ useMaintenanceWindows: () => ({ data: undefined }) }));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useIsRestoring: () => false,
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/monitors/m1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/actions/delete-monitor", () => ({ deleteMonitor: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ recentMonitorResultsLimit: 10 }) }));
jest.mock("@/hooks/use-locations", () => ({ useLocationMetadata: () => ({ locations: [] }) }));
jest.mock("@/hooks/use-monitors", () => ({ MONITORS_QUERY_KEY: ["monitors"], MONITOR_QUERY_KEY: ["monitor"] }));
jest.mock("@/hooks/use-dashboard", () => ({ DASHBOARD_QUERY_KEY: ["dashboard"] }));
// Query data is hidden until hydration by the hooks themselves; here both renders see none.
jest.mock("@/hooks/use-monitor-details", () => ({
  useMonitorStats: () => ({ stats: null }),
  useMonitorResults: () => ({ results: [], pagination: null, isFetching: false, isPlaceholderData: false }),
  useMonitorPermissions: () => ({ canEdit: true, canDelete: true, canToggle: true, isLoading: false }),
  useMonitorHistory: () => ({ history: undefined, isLoading: false, isPlaceholderData: false, error: null, refetch: jest.fn() }),
}));
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => null }));
jest.mock("@/components/monitors/ai-monitor-analyze-button", () => ({ AIMonitorAnalyzeButton: () => null }));
jest.mock("@/components/nav-user", () => ({ NavUser: () => null }));

const MIN = 60_000;
const serverNow = Date.parse("2026-12-03T12:03:59.500Z");

// A process reads its time zone once at start (setting process.env.TZ inside Jest changes nothing), and CI runs in UTC,
// where a zone-dependent server HTML still hydrates cleanly. So the specs below also run in a child Jest in a zone ahead of UTC.
const VIEWER_ZONE = "Asia/Kolkata";
const IN_CHILD = process.env.HYDRATION_ZONE_CHILD === "1";

afterEach(() => jest.useRealTimers());

/** Server HTML at `serverNow`, hydrated `clientDelayMs` later; returns React's recoverable (#418) errors. */
async function hydrateLater(monitor: never, clientDelayMs: number) {
  jest.useFakeTimers({ now: serverNow, advanceTimers: true });
  const html = renderToString(<MonitorDetailClient monitor={monitor} />);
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
      root = hydrateRoot(container, <MonitorDetailClient monitor={monitor} />, { onRecoverableError });
    });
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
