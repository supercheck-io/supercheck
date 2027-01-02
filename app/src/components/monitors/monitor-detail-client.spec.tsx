import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { sameModel, MonitorDetailClient } from "./monitor-detail-client";
import { formatTimestamp } from "@/lib/date-utils";
import { formatStampInZone } from "./heartbeat-format";

jest.mock("./heartbeat-format", () => {
  const actual = jest.requireActual("./heartbeat-format");
  return { ...actual, formatStampInZone: jest.fn(actual.formatStampInZone) };
});

const invalidateQueries = jest.fn();
jest.mock("./monitor-tags-field", () => ({ MonitorTagList: () => null }));
jest.mock("./monitor-when-it-fails", () => ({ MonitorWhenItFails: (props: object) => <div data-testid="when-it-fails-line">{JSON.stringify(props)}</div> }));
jest.mock("@/components/sre/incidents/new-incident-action", () => ({ NewIncidentAction: () => <button>Declare incident</button> }));
jest.mock("@/components/maintenance/maintenance-windows-panel", () => ({
  MonitorMaintenanceBar: () => null,
  ServiceMaintenanceAction: () => null,
  maintenanceEndLabel: (end: Date) => end.toISOString(),
}));
let mockWindows: unknown[] | undefined;
const maintenanceQuery = jest.fn(() => ({ data: mockWindows }));
// The real hook reads the project context, which the notification view has none of.
jest.mock("@/hooks/use-maintenance-windows", () => ({ useMaintenanceWindows: () => maintenanceQuery() }));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries }),
  useIsRestoring: () => false,
}));
const mockReplace = jest.fn();
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  usePathname: () => "/monitors/hb1",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/actions/delete-monitor", () => ({ deleteMonitor: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ recentMonitorResultsLimit: 10 }) }));
jest.mock("@/hooks/use-locations", () => ({ useLocationMetadata: () => ({ locations: [] }) }));
jest.mock("@/hooks/use-monitors", () => ({
  MONITORS_QUERY_KEY: ["monitors"],
  MONITOR_QUERY_KEY: ["monitor"],
}));
jest.mock("@/hooks/use-dashboard", () => ({ DASHBOARD_QUERY_KEY: ["dashboard"] }));
let mockResults: unknown[] = [];
let mockPagination: { total: number; totalPages?: number } | null = null;
let mockFetching = false;
let mockPlaceholder = false;
let locationFilterProps: { availableLocations: string[] } | null = null;
jest.mock("@/hooks/use-monitor-details", () => ({
  MONITOR_RESULTS_KEY: ["monitor-results"],
  MONITOR_STATS_KEY: ["monitor-stats"],
  MONITOR_HISTORY_KEY: ["monitor-history"],
  useMonitorStats: () => ({ stats: mockStats }),
  useMonitorResults: () => ({ results: mockResults, pagination: mockPagination, isFetching: mockFetching, isPlaceholderData: mockPlaceholder, error: mockResultsError, refetch: mockRefetch }),
  useMonitorPermissions: () => ({ canEdit: mockCanEdit, canDelete: true, canToggle: true, isLoading: false }),
  useMonitorHistory: (...args: unknown[]) => {
    historyArgs = args;
    return { history: mockHistory, isLoading: false, isPlaceholderData: mockHistoryStale, error: mockHistoryError, refetch: jest.fn() };
  },
}));
let mockCanEdit = true;
let mockHistory: unknown = undefined;
let mockHistoryError: Error | null = null;
let mockResultsError: Error | null = null;
const mockRefetch = jest.fn();
let mockHistoryStale = false;
let historyArgs: unknown[] = [];
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => null }));
jest.mock("@/components/monitors/ai-monitor-analyze-button", () => ({ AIMonitorAnalyzeButton: () => null }));
let mockStats: unknown = null;
const mockRefresh = jest.fn();
const mockRouter = { push: jest.fn(), refresh: mockRefresh, replace: (...args: unknown[]) => mockReplace(...args) };
let chartProps: { data: { firstToken?: number | null }[]; showFirstToken?: boolean } | null = null;
jest.mock("@/components/monitors/response-time-line-chart", () => ({
  ResponseTimeBarChart: (props: typeof chartProps) => {
    chartProps = props;
    return null;
  },
}));
let availabilityProps: { data: { t: number; outside?: string }[]; description?: string } | null = null;
jest.mock("./AvailabilityBarChart", () => ({
  formatPointTime: ({ t }: { t: number }) => new Date(t).toISOString(),
  AvailabilityBarChart: (props: { titleInfo?: React.ReactNode; headerActions?: React.ReactNode; footer?: React.ReactNode; data: { t: number; outside?: string }[]; description?: string }) => {
    availabilityProps = props;
    return <>{props.titleInfo}{props.headerActions}{props.footer}</>;
  },
}));
jest.mock("./location-filter-dropdown", () => ({
  LocationFilterDropdown: (props: { availableLocations: string[] }) => {
    locationFilterProps = props;
    return null;
  },
}));
jest.mock("@/components/nav-user", () => ({ NavUser: () => null }));
jest.mock("@/components/ui/calendar", () => ({ Calendar: () => null }));

const HOUR = 3_600_000;
/** A /history response; bucket times are relative to now. */
const history = (extra: object = {}) => ({
  range: "24h",
  bucketMs: 15 * 60_000,
  from: Date.now() - 24 * HOUR,
  to: Date.now(),
  buckets: [],
  summary: { totalChecks: 0, upChecks: 0, uptimePercentage: null, avgResponseTimeMs: null, p95ResponseTimeMs: null },
  retainedFrom: null,
  ...extra,
});

const monitor = {
  id: "m1",
  name: "Site",
  type: "website",
  target: "https://example.test",
  status: "up",
  frequencyMinutes: 5,
  recentResults: [],
} as never;

it("keeps check result cells on one line with an ellipsis", async () => {
  const error = "Received status code: 500, expected: 200-299 from https://example.test/health";
  const checkedAtValue = new Date(Date.now() - 20_000).toISOString();
  mockResults = [
    {
      id: "r1",
      monitorId: "m1",
      checkedAt: checkedAtValue,
      isUp: false,
      responseTimeMs: 360,
      location: "asia-pacific-southeast-two",
      details: { errorMessage: error },
    },
  ];
  try {
    render(<MonitorDetailClient monitor={monitor} />);

    // The failure text is back in its own Error column, clipped with the full text on hover.
    expect(screen.getByRole("columnheader", { name: "Error" })).toBeInTheDocument();
    expect(await screen.findByTestId("result-error")).toHaveTextContent(error);
    expect(screen.getByText(error)).toHaveClass("truncate");
    expect(screen.queryByRole("button", { name: "Show error" })).toBeNull();
    // Compact time never truncates; the full timestamp is in the title.
    const checkedAt = screen.getByText("just now");
    expect(checkedAt).toHaveAttribute("title", formatTimestamp(checkedAtValue, { seconds: true }));
    expect(checkedAt).toHaveClass("whitespace-nowrap");
    const location = screen.getByText("Asia Pacific Southeast Two");
    for (const cell of [location]) {
      expect(cell).toHaveClass("truncate");
      expect(cell.closest("td")).toHaveClass("overflow-hidden");
    }
    // Hover and keyboard reveal of clipped text is covered in truncated-text-with-tooltip.spec.tsx.
  } finally {
    mockResults = [];
  }
});

it("shows the report button in the Result cell and the error in the Error column for a failed synthetic check", async () => {
  mockResults = [{ id: "r7", monitorId: "m9", checkedAt: new Date().toISOString(), isUp: false, responseTimeMs: 40, location: null, testExecutionId: "run1", details: { reportUrl: "r", errorMessage: "boom" } }];
  try {
    render(<MonitorDetailClient monitor={{ id: "m9", name: "Bot", type: "synthetic_test", target: "t1", status: "down", frequencyMinutes: 5, config: { testId: "t1" }, recentResults: [] } as never} />);
    expect(await screen.findByRole("button", { name: "View test report" })).toBeInTheDocument();
    expect(screen.getByTestId("result-error")).toHaveTextContent("boom");
  } finally {
    mockResults = [];
  }
});

it("links the report of a passing synthetic check too", async () => {
  mockResults = [{ id: "r8", monitorId: "m9", checkedAt: new Date().toISOString(), isUp: true, responseTimeMs: 40, location: null, testExecutionId: "run2", testReportS3Url: "s3://r" }];
  try {
    render(<MonitorDetailClient monitor={{ id: "m9", name: "Bot", type: "synthetic_test", target: "t1", status: "up", frequencyMinutes: 5, config: { testId: "t1" }, recentResults: [] } as never} />);
    expect(await screen.findByRole("button", { name: "View test report" })).toBeInTheDocument();
    expect(screen.getByTestId("result-error")).toHaveTextContent("N/A");
  } finally {
    mockResults = [];
  }
});

it("shows a dash for an invalid check time and accepts a Date or a number", async () => {
  const row = (id: string, checkedAt: unknown) => ({ id, monitorId: "m1", checkedAt, isUp: true, responseTimeMs: 10, location: null, details: null });
  mockResults = [row("a", "not a date"), row("b", new Date(Date.now() - 3 * 3_600_000)), row("c", Date.now() - 2 * 86_400_000)];
  try {
    render(<MonitorDetailClient monitor={monitor} />);
    expect(await screen.findByText("3h ago")).toBeInTheDocument();
    expect(screen.getByText("2d ago")).toBeInTheDocument();
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  } finally {
    mockResults = [];
  }
});

it("shows a check time in compact form", async () => {
  mockResults = [{ id: "r1", monitorId: "m1", checkedAt: new Date(Date.now() - 2 * 3_600_000 - 5_000).toISOString(), isUp: true, responseTimeMs: 40, location: null, details: null }];
  try {
    render(<MonitorDetailClient monitor={monitor} />);
    expect(await screen.findByText("2h ago")).toBeInTheDocument();
  } finally {
    mockResults = [];
  }
});

it("shows N/A in the Error column for a passing check", async () => {
  mockResults = [{ id: "r1", monitorId: "m1", checkedAt: new Date().toISOString(), isUp: true, responseTimeMs: 40, location: null, details: null }];
  try {
    render(<MonitorDetailClient monitor={monitor} />);
    expect(await screen.findByText("40 ms")).toBeInTheDocument();
    expect(screen.getByTestId("result-error")).toHaveTextContent("N/A");
  } finally {
    mockResults = [];
  }
});

describe("MCP server monitor detail", () => {
  const mcpMonitor = {
    id: "m2", name: "Freight MCP", type: "mcp_server", target: "https://mcp.example.test", status: "up", frequencyMinutes: 5,
    config: { mcpState: { baseline: { hash: "h", takenAt: "2026-11-01T00:00:00Z", tools: [{ name: "track", fingerprint: "f" }] } } },
    recentResults: [],
  } as never;
  const mcpRow = { id: "r5", monitorId: "m2", checkedAt: new Date().toISOString(), isUp: true, responseTimeMs: 120, location: null, details: { mcp: { toolCount: 4, protocol: "2025-06-18", serverName: "lumen-freight-mcp", serverVersion: "1.8.2" } } };

  it("puts the tools, server and protocol in a popover from the Tools button, not a card under the charts", async () => {
    mockResults = [mcpRow];
    try {
      render(<MonitorDetailClient monitor={{ ...(mcpMonitor as object), recentResults: [mcpRow] } as never} />);
      expect(screen.queryByText("MCP server")).toBeNull();
      expect(screen.queryByTestId("mcp-tools-panel")).toBeNull();
      expect(screen.getAllByText(/^(Current|Last 24 hours)$/)).toHaveLength(2);
      fireEvent.click(screen.getByTestId("mcp-tools-button"));
      expect(await screen.findByTestId("mcp-server-meta")).toHaveTextContent("lumen-freight-mcp 1.8.2 · MCP 2025-06-18");
      expect(screen.getByTestId("mcp-tool-list")).toHaveTextContent("track");
      expect(await screen.findByTestId("mcp-row-tools")).toHaveTextContent("4");
    } finally {
      mockResults = [];
    }
  });

  it("ends the columns with Error and drops the minimum width on desktop", async () => {
    mockResults = [mcpRow];
    try {
      render(<MonitorDetailClient monitor={mcpMonitor} />);
      expect(await screen.findByTestId("mcp-row-tools")).toBeInTheDocument();
      expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Result", "Checked At", "Location", "Response", "Tools", "Error"]);
      expect(screen.getByRole("table")).toHaveClass("lg:min-w-0");
    } finally {
      mockResults = [];
    }
  });
});

it("badges a check made during maintenance in the results table", async () => {
  const row = (id: string, inMaintenance: boolean) => ({
    id, monitorId: "m1", checkedAt: new Date().toISOString(), isUp: false, responseTimeMs: 10, location: null, details: null, inMaintenance,
  });
  mockResults = [row("r1", true), row("r2", false)];
  try {
    render(<MonitorDetailClient monitor={monitor} />);
    const badges = await screen.findAllByTestId("result-maintenance-badge");
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveAccessibleName("Checked during maintenance");
  } finally {
    mockResults = [];
  }
});

it("invalidates the dashboard and the single-monitor cache after pausing", async () => {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) }) as never;
  render(<MonitorDetailClient monitor={monitor} />);
  fireEvent.click(await screen.findByRole("button", { name: /Pause/ }));
  await waitFor(() => expect(invalidateQueries).toHaveBeenCalled());
  const keys = invalidateQueries.mock.calls.map((c) => c[0].queryKey);
  expect(keys).toContainEqual(["dashboard"]);
  expect(keys).toContainEqual(["monitor", "m1"]);
});

const checkResult = (responseTimeMs: number) => ({
  id: `r${responseTimeMs}`,
  monitorId: "m1",
  checkedAt: new Date(Date.now() - 20_000).toISOString(),
  isUp: true,
  responseTimeMs,
  location: "eu-central",
  details: {},
});

it("shows response times in ms below one second and in seconds above", async () => {
  mockResults = [checkResult(360), checkResult(1250)];
  try {
    render(<MonitorDetailClient monitor={monitor} />);
    expect(await screen.findByText("360 ms")).toBeInTheDocument();
    expect(screen.getByText("1.25 s")).toBeInTheDocument();
  } finally {
    mockResults = [];
  }
});

it("does not append + to the exact paginated result count", async () => {
  mockResults = [checkResult(100)];
  mockPagination = { total: 25 };
  try {
    render(<MonitorDetailClient monitor={monitor} />);
    expect(await screen.findByText("Showing 1 of 25 checks")).toBeInTheDocument();
  } finally {
    mockResults = [];
    mockPagination = null;
  }
});

it("offers every configured location in the filter, not only those seen in recent results", async () => {
  locationFilterProps = null;
  const configured = {
    ...(monitor as object),
    config: { locationConfig: { enabled: true, locations: ["us-east", "eu-central"], threshold: 50, strategy: "majority" } },
    recentResults: [],
  } as never;
  render(<MonitorDetailClient monitor={configured} />);
  await waitFor(() => expect(locationFilterProps?.availableLocations).toEqual(["eu-central", "us-east"]));
});

it("ignores a non-array locations value instead of crashing", async () => {
  const bad = { ...(monitor as object), config: { locationConfig: { locations: "eu-central" } }, recentResults: [] } as never;
  expect(() => render(<MonitorDetailClient monitor={bad} />)).not.toThrow();
});

it("flags the locations the worker found silent, and nothing otherwise", () => {
  const withStale = { ...(monitor as object), config: { locationConfig: { enabled: true, locations: ["eu-central", "asia-pacific"] }, staleLocations: { "asia-pacific": "2026-12-17T08:00:00Z" } }, recentResults: [] } as never;
  const { unmount } = render(<MonitorDetailClient monitor={withStale} />);
  expect(screen.getByTestId("stale-locations")).toHaveTextContent("No recent results from asia-pacific");
  unmount();
  render(<MonitorDetailClient monitor={{ ...(monitor as object), config: {}, recentResults: [] } as never} />);
  expect(screen.queryByTestId("stale-locations")).toBeNull();
});

it("says when a running monitor has had no recent check, instead of naming each silent location", () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const silent = {
    ...(monitor as object), type: "http_request", status: "up", enabled: true, frequencyMinutes: 5, createdAt: ago(10_000), lastCheckedAt: ago(180), recentResults: [],
    config: { locationConfig: { enabled: true, locations: ["eu-central", "asia-pacific"] }, staleLocations: { "asia-pacific": ago(180) } },
  };
  const { unmount } = render(<MonitorDetailClient monitor={silent as never} />);
  expect(screen.getByTestId("missing-checks")).toHaveTextContent("No recent check. Last one 3h ago.");
  expect(screen.queryByTestId("stale-locations")).toBeNull();
  unmount();
  for (const over of [{ lastCheckedAt: ago(2) }, { status: "paused" }]) {
    const view = render(<MonitorDetailClient monitor={{ ...silent, ...over } as never} />);
    expect(screen.queryByTestId("missing-checks")).toBeNull();
    view.unmount();
  }
});

it("hides a stale entry for a location that was removed from the config", () => {
  const removed = { ...(monitor as object), config: { locationConfig: { enabled: true, locations: ["eu-central", "us-east"] }, staleLocations: { "asia-pacific": "2026-12-17T08:00:00Z" } }, recentResults: [] } as never;
  render(<MonitorDetailClient monitor={removed} />);
  expect(screen.queryByTestId("stale-locations")).toBeNull();
});

describe("AI endpoint monitor", () => {
  const ai = { firstTokenMs: 420, totalMs: 900, servedModel: "gpt-4o-mini-2024-07-18", promptTokens: 15, completionTokens: 6, totalTokens: 1234 };
  const result = (details: object) => ({
    id: "r1", monitorId: "m2", checkedAt: new Date(Date.now() - 20_000).toISOString(), isUp: true, status: "up", isStatusChange: false, responseTimeMs: 900, location: "eu-central", details,
  });
  const aiMonitor = (extra: object = {}) =>
    ({
      id: "m2", name: "LLM", type: "http_request", target: "https://api.openai.com/v1/chat/completions", status: "up", frequencyMinutes: 5,
      config: { aiEndpoint: { model: "gpt-4o-mini" } }, recentResults: [result({ ai })], ...extra,
    }) as never;

  it("keeps first token, tokens and models in the AI details popover, with host and model as the subtitle", async () => {
    mockResults = [result({ ai })];
    mockHistory = history({ buckets: [{ t: Date.now() - 900_000, total: 1, up: 1, avgMs: 900, firstTokenMs: 420 }] });
    try {
      render(<MonitorDetailClient monitor={aiMonitor()} />);
      expect(screen.queryByTestId("ai-endpoint-panel")).toBeNull();
      fireEvent.click(screen.getByTestId("ai-endpoint-button"));
      expect(screen.getByTestId("ai-stat-first-token")).toHaveTextContent("First token");
      expect(screen.getByTestId("ai-stat-first-token")).toHaveTextContent("420");
      expect(screen.getByTestId("ai-stat-tokens")).toHaveTextContent("Tokens per call");
      expect(screen.getByTestId("ai-stat-tokens")).toHaveTextContent("1,234");
      expect(screen.getByTestId("ai-stat-served-model")).toHaveTextContent("gpt-4o-mini-2024-07-18");
      // A dated snapshot of the requested model is the same model, not a mismatch.
      expect(screen.getByTestId("ai-stat-served-model")).not.toHaveTextContent("differs");
      expect(screen.getByTestId("ai-stat-requested-model")).toHaveTextContent("gpt-4o-mini");
      expect(screen.getByTestId("ai-stat-token-split")).toHaveTextContent("15 / 6");
      expect(screen.getByTestId("monitor-ai-subtitle")).toHaveTextContent("api.openai.com · gpt-4o-mini");
      expect(screen.getByRole("columnheader", { name: "First token" })).toBeInTheDocument();
      expect(screen.getByRole("columnheader", { name: "Tokens" })).toBeInTheDocument();
      expect(await screen.findByTestId("ai-row-first-token")).toHaveTextContent("420");
      expect(screen.getByTestId("ai-row-tokens")).toHaveTextContent("1,234");
      expect(chartProps?.showFirstToken).toBe(true);
      expect(chartProps?.data[0].firstToken).toBe(420);
    } finally {
      mockResults = [];
      mockHistory = undefined;
    }
  });

  it("rounds a fractional first token value for the stat, the table and the chart", async () => {
    const fractional = result({ ai: { ...ai, firstTokenMs: 823.418292 } });
    mockResults = [fractional];
    try {
      render(<MonitorDetailClient monitor={aiMonitor({ recentResults: [fractional] })} />);
      fireEvent.click(screen.getByTestId("ai-endpoint-button"));
      expect(screen.getByTestId("ai-stat-first-token")).toHaveTextContent("823 ms");
      expect(screen.getByTestId("ai-stat-first-token")).not.toHaveTextContent("823.4");
    } finally {
      mockResults = [];
    }
  });

  it.each([
    ["gpt-4o-mini", "gpt-4o-mini-2024-07-18", true],
    ["GPT-4o", "gpt-4o-2024-08-06", true],
    ["claude-3-5-sonnet-latest", "claude-3-5-sonnet-20241022", true],
    ["lumen-assist-1", "lumen-assist-1", true],
    ["gpt-4o", "gpt-4o-mini-2024-07-18", false],
    ["gpt-4", "gpt-4o", false],
  ])("sameModel(%s, %s) is %s", (requested, served, same) => {
    expect(sameModel(requested, served)).toBe(same);
  });

  it("flags a served model from another family than the one requested", () => {
    mockResults = [result({ ai: { ...ai, servedModel: "gpt-3.5-turbo" } })];
    try {
      render(<MonitorDetailClient monitor={aiMonitor({ recentResults: [result({ ai: { ...ai, servedModel: "gpt-3.5-turbo" } })] })} />);
      fireEvent.click(screen.getByTestId("ai-endpoint-button"));
      expect(screen.getByTestId("ai-stat-served-model")).toHaveTextContent("Served model (differs)");
      expect(screen.getByTestId("ai-stat-served-model")).toHaveTextContent("gpt-3.5-turbo");
    } finally {
      mockResults = [];
    }
  });

  it("shows dashes before the first check and ignores any stored aiEndpointState", () => {
    render(<MonitorDetailClient monitor={aiMonitor({ recentResults: [], config: { aiEndpoint: { model: "m" }, aiEndpointState: { lastServedModel: "stored-model" } } })} />);
    fireEvent.click(screen.getByTestId("ai-endpoint-button"));
    expect(screen.getByTestId("ai-endpoint-panel")).toHaveTextContent("Shown after the first check.");
    expect(screen.getByTestId("ai-stat-served-model")).toHaveTextContent("—");
    expect(screen.getByTestId("ai-stat-first-token")).toHaveTextContent("—");
  });

  it("adds nothing for a plain HTTP monitor", () => {
    render(<MonitorDetailClient monitor={{ ...(monitor as object), type: "http_request", config: { method: "GET" } } as never} />);
    expect(screen.queryByTestId("ai-endpoint-button")).toBeNull();
    expect(screen.queryByTestId("monitor-ai-subtitle")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "First token" })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Tokens" })).toBeNull();
    expect(chartProps?.showFirstToken).toBe(false);
  });
});

describe("heartbeat monitor detail", () => {
  const summary = (state: string, extra: Record<string, unknown> = {}) => ({
    state,
    lastPingAt: null,
    lastPingKind: null,
    lastStartAt: null,
    nextExpectedAt: null,
    graceMinutes: 10,
    ...extra,
  });
  const heartbeatMonitor = (state: string, extra: Record<string, unknown> = {}, recentResults: unknown[] = []) =>
    ({
      id: "hb1",
      name: "Nightly backup",
      type: "heartbeat",
      target: "",
      status: state === "late" ? "up" : state,
      frequencyMinutes: 60,
      recentResults,
      heartbeat: summary(state, extra),
    }) as never;

  beforeEach(() => {
    chartProps = null;
    mockSearch = "";
    mockReplace.mockClear();
    global.fetch = jest.fn() as never;
  });

  const pinged = (extra: Record<string, unknown> = {}) => ({
    lastPingAt: new Date(Date.now() - 60_000).toISOString(),
    nextExpectedAt: new Date(Date.now() + 3_540_000).toISOString(),
    ...extra,
  });
  const runRow = { id: "r1", monitorId: "hb1", checkedAt: new Date(Date.now() - 60_000).toISOString(), isUp: true, responseTimeMs: 248_000, location: "local", details: { heartbeat: { kind: "ping" } } };

  it.each(["up", "late", "down", "pending", "paused"])("shows the %s badge and the schedule, not a target", (state) => {
    render(<MonitorDetailClient monitor={heartbeatMonitor(state)} />);
    expect(screen.getByTestId("heartbeat-state-badge")).toHaveAttribute("data-state", state);
    expect(screen.getByTestId("monitor-heartbeat-subtitle")).toHaveTextContent("Every 1 h · grace 10 min");
  });

  it("shows ping and uptime stat cards in the header, not response-time ones", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged())} />);
    const header = screen.getByTestId("monitor-detail-header");
    for (const label of ["Pings", "Uptime", "Last 24 hours", "Last 30 days"]) {
      expect(within(header).getByText(label)).toBeInTheDocument();
    }
    for (const label of ["Avg Resp", "P95 Resp", "Current"]) {
      expect(screen.queryByText(label)).toBeNull();
    }
  });

  it("shows the URL panel, waiting note and both empty cards for a never-pinged monitor", async () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("pending")} />);
    expect(screen.queryByRole("tab", { name: "Setup" })).toBeNull();
    expect(screen.getByTestId("heartbeat-ping-url-panel")).toBeInTheDocument();
    expect(screen.getByTestId("heartbeat-waiting")).toHaveTextContent("Waiting for the first ping");
    expect(screen.getByTestId("heartbeat-ping-history")).toBeInTheDocument();
    expect(screen.getByTestId("heartbeat-ping-history-empty")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Reveal" })).toBeInTheDocument();
  });

  it("shows the URL panel and ping history together once pinged, with no tabs", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged())} />);
    expect(screen.queryByRole("tab", { name: "Overview" })).toBeNull();
    expect(screen.getByTestId("heartbeat-ping-url-panel")).toBeInTheDocument();
    expect(screen.getByTestId("heartbeat-ping-history")).toBeInTheDocument();
    expect(screen.queryByTestId("heartbeat-waiting")).toBeNull();
  });

  it("keeps the heartbeat layout without a summary, as in the notification view", () => {
    const { heartbeat: omitted, ...bare } = heartbeatMonitor("up") as unknown as Record<string, unknown>;
    void omitted;
    maintenanceQuery.mockClear();
    render(<MonitorDetailClient monitor={bare as never} isNotificationView />);
    expect(maintenanceQuery).not.toHaveBeenCalled();
    expect(screen.getByTestId("heartbeat-layout")).toBeInTheDocument();
    expect(screen.getByTestId("heartbeat-ping-history")).toBeInTheDocument();
    expect(screen.queryByTestId("heartbeat-overview")).toBeNull();
  });

  it("shows last ping, next ping, run and uptime in the header stats and the schedule in the subtitle", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged(), [runRow])} />);
    const overview = screen.getByTestId("heartbeat-overview");
    for (const label of ["Last ping", "Next ping", "Last run", "Last 24 hours", "Last 30 days"]) {
      expect(within(overview).getByText(label)).toBeInTheDocument();
    }
    expect(screen.getByTestId("monitor-heartbeat-subtitle")).toHaveTextContent("Every 1 h · grace 10 min");
  });

  it("shows the last exit code only when a ping carried one", () => {
    const { unmount } = render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged({ lastExitCode: 3 }))} />);
    expect(screen.getByTestId("heartbeat-stat-exit-code")).toHaveTextContent(/^3$/);
    unmount();
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged({ lastExitCode: 0 }))} />);
    expect(screen.getByTestId("heartbeat-stat-exit-code")).toHaveTextContent(/^0$/);
  });

  it("formats the ping tooltips in the monitor's time zone", () => {
    jest.mocked(formatStampInZone).mockClear();
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged({ cron: "0 2 * * *", timezone: "Asia/Kolkata" }))} />);
    const zones = jest.mocked(formatStampInZone).mock.calls.map(([, zone]) => zone);
    expect(zones.length).toBeGreaterThanOrEqual(2);
    expect(zones.every((zone) => zone === "Asia/Kolkata")).toBe(true);
  });

  it("hides the exit code when none was received", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged({ lastExitCode: null }))} />);
    expect(screen.queryByTestId("heartbeat-stat-exit-code")).toBeNull();
  });

  it("shows last ping, next ping and last run duration in the overview", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged(), [runRow])} />);
    expect(screen.getByTestId("heartbeat-stat-last-ping")).toHaveTextContent(/^1m ago$/);
    expect(screen.getByTestId("heartbeat-stat-next")).toHaveTextContent(/^in 5[89]m$/);
    expect(screen.getByTestId("heartbeat-stat-duration")).toHaveTextContent("4 min 08 s");
  });

  it("stacks the run duration chart under availability only when durations exist, else shows a one-line hint", () => {
    const { unmount } = render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged())} />);
    expect(chartProps).toBeNull();
    expect(screen.getByTestId("heartbeat-run-duration-hint")).toBeInTheDocument();
    unmount();
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged(), [runRow])} />);
    expect(screen.queryByTestId("heartbeat-run-duration-hint")).toBeNull();
    expect(chartProps).toMatchObject({ title: "Run duration" });
    expect(availabilityProps).not.toBeNull();
  });

  it("shows Paused instead of a deadline while paused", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("paused", pinged())} />);
    expect(screen.getByTestId("heartbeat-stat-next")).toHaveTextContent("Paused");
  });

  it("omits the next ping before the first ping, whatever the summary holds", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("pending", { nextExpectedAt: new Date(Date.now() - 60_000).toISOString() })} />);
    expect(screen.getByTestId("heartbeat-stat-last-ping")).toHaveTextContent("No pings yet");
    expect(screen.getByTestId("heartbeat-stat-next")).toHaveTextContent("—");
    expect(screen.queryByTestId("heartbeat-stat-duration")).toBeNull();
    expect(screen.getByTestId("heartbeat-stat-failed")).toHaveTextContent("—");
  });

  it("shows failed runs for 24h and 30d and hides the duration until the job calls /start", () => {
    mockStats = { period24h: { totalChecks: 15, upChecks: 2, uptimePercentage: 13.33, avgResponseTimeMs: null, p95ResponseTimeMs: null }, period30d: { totalChecks: 15, upChecks: 2, uptimePercentage: 13.33, avgResponseTimeMs: null, p95ResponseTimeMs: null } };
    const plain = { ...runRow, responseTimeMs: null };
    try {
      render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged(), [plain])} />);
    } finally {
      mockStats = null;
    }
    expect(screen.queryByText("Last run")).toBeNull();
    expect(screen.getByTestId("heartbeat-stat-failed")).toHaveTextContent("13 of 15");
    expect(screen.getByTestId("heartbeat-stat-failed-30d")).toHaveTextContent("13 of 15");
    expect(screen.queryByRole("columnheader", { name: "Run duration" })).toBeNull();
  });

  it("shows the duration stat and column, alongside the failed counts, once the job has called /start", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged({ lastStartAt: new Date(Date.now() - 120_000).toISOString() }))} />);
    expect(screen.getByText("Last run")).toBeInTheDocument();
    expect(screen.getByTestId("heartbeat-stat-failed")).toBeInTheDocument();
  });

  it("shows the last real run's duration when the newest row is a missed run", () => {
    const missed = { ...runRow, id: "r0", isUp: false, responseTimeMs: null, details: { heartbeat: { kind: "missed" } } };
    render(<MonitorDetailClient monitor={heartbeatMonitor("down", pinged(), [missed, runRow])} />);
    expect(screen.getByTestId("heartbeat-stat-duration")).toHaveTextContent("4 min 08 s");
  });

  it("explains a green availability bar as a received success ping, not a punctual one", async () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged())} />);
    fireEvent.click(screen.getAllByRole("button", { name: "About availability" })[0]);
    expect(await screen.findByText("Green: a success ping was received.")).toBeInTheDocument();
    expect(screen.queryByText(/arrived on time/)).not.toBeInTheDocument();
  });

  it("shows how long a heartbeat has been down, next to its badge", () => {
    const changed = new Date(Date.now() - 2 * 3_600_000).toISOString();
    render(<MonitorDetailClient monitor={{ ...(heartbeatMonitor("down", pinged()) as object), lastStatusChangeAt: changed } as never} />);
    expect(screen.getByTestId("heartbeat-status-hint")).toHaveTextContent(/^since /);
  });

  it("hides the hint while the badge shows a /fail the sweep has not turned into the stored status yet", () => {
    const changed = new Date(Date.now() - 2 * 3_600_000).toISOString();
    render(<MonitorDetailClient monitor={{ ...(heartbeatMonitor("down", pinged()) as object), status: "up", lastStatusChangeAt: changed } as never} />);
    expect(screen.queryByTestId("heartbeat-status-hint")).toBeNull();
  });

  it("does not show a run in progress for a /start older than one interval plus grace", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("down", pinged({ lastStartAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), lastPingAt: new Date(Date.now() - 3 * 3_600_000).toISOString() }), [runRow])} />);
    expect(screen.getByTestId("heartbeat-stat-duration")).toHaveTextContent("4 min 08 s");
  });

  it("reloads the summary every 30 s for an open heartbeat, whether or not a run is in progress", () => {
    jest.useFakeTimers();
    try {
      mockRefresh.mockClear();
      invalidateQueries.mockClear();
      const idle = render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged(), [runRow])} />);
      act(() => { jest.advanceTimersByTime(30_000); });
      expect(mockRefresh).toHaveBeenCalled();
      // The ping table and stats reload too, since router.refresh() does not touch React Query.
      const keys = invalidateQueries.mock.calls.map((c) => c[0].queryKey[0]);
      expect(keys).toEqual(expect.arrayContaining(["monitor-results", "monitor-stats"]));
      idle.unmount();
      mockRefresh.mockClear();
      const running = pinged({ lastStartAt: new Date(Date.now() - 60_000).toISOString(), lastPingAt: new Date(Date.now() - 3_600_000).toISOString() });
      render(<MonitorDetailClient monitor={heartbeatMonitor("up", running, [runRow])} />);
      act(() => { jest.advanceTimersByTime(30_000); });
      expect(mockRefresh).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("reloads another monitor's summary, stats and charts every 30 s too, so Last checked stays current", () => {
    jest.useFakeTimers();
    try {
      mockRefresh.mockClear();
      invalidateQueries.mockClear();
      render(<MonitorDetailClient monitor={monitor} />);
      act(() => { jest.advanceTimersByTime(30_000); });
      expect(mockRefresh).toHaveBeenCalled();
      expect(invalidateQueries.mock.calls.map((c) => c[0].queryKey[0])).toEqual(expect.arrayContaining(["monitor-results", "monitor-stats", "monitor-history"]));
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not reload the notification view on a timer", () => {
    jest.useFakeTimers();
    try {
      mockRefresh.mockClear();
      render(<MonitorDetailClient monitor={monitor} isNotificationView />);
      act(() => { jest.advanceTimersByTime(60_000); });
      expect(mockRefresh).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("shows the duration column in the notification view when the history page has durations", () => {
    mockResults = [runRow];
    try {
      const { heartbeat: omitted, ...bare } = heartbeatMonitor("up", {}, []) as unknown as Record<string, unknown>;
      void omitted;
      render(<MonitorDetailClient monitor={bare as never} isNotificationView />);
      expect(screen.getByRole("columnheader", { name: "Run duration" })).toBeInTheDocument();
    } finally {
      mockResults = [];
    }
  });

  it("shows a run in progress while /start is newer than the last ping", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("up", pinged({ lastStartAt: new Date(Date.now() - 5 * 60_000 - 1000).toISOString(), lastPingAt: new Date(Date.now() - 3_600_000).toISOString() }), [runRow])} />);
    expect(screen.getByTestId("heartbeat-stat-duration")).toHaveTextContent(/^Running · 5m$/);
  });

  it("shows overdue when down", () => {
    render(<MonitorDetailClient monitor={heartbeatMonitor("down", pinged({ lastPingAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), nextExpectedAt: new Date(Date.now() - 3 * 60_000).toISOString() }))} />);
    expect(screen.getByTestId("heartbeat-stat-last-ping")).toHaveTextContent(/^3h ago$/);
    expect(screen.getByTestId("heartbeat-stat-next")).toHaveTextContent(/^overdue 3m$/);
  });
});

describe("agent test monitor", () => {
  const row = (details: object) => ({
    id: "r9", monitorId: "m9", checkedAt: new Date(Date.now() - 20_000).toISOString(), isUp: true, status: "up", isStatusChange: false, responseTimeMs: 900, location: "eu-central", details,
  });
  const synthetic = { id: "m9", name: "Bot", type: "synthetic_test", target: "t1", status: "up", frequencyMinutes: 5, config: { testId: "t1" }, recentResults: [] } as never;

  it("adds a Pass rate column from details.agent", async () => {
    mockResults = [row({ agent: { passRate: 0.8, attempts: 10, totalTokens: 900 } })];
    try {
      render(<MonitorDetailClient monitor={synthetic} />);
      expect(screen.getByRole("columnheader", { name: "Pass rate" })).toBeInTheDocument();
      expect(await screen.findByTestId("agent-row-pass-rate")).toHaveTextContent("80%");
    } finally {
      mockResults = [];
    }
  });

  it("keeps the Pass rate column when the current page has no agent rows but loaded results do", () => {
    mockResults = [row({})];
    try {
      render(<MonitorDetailClient monitor={{ ...(synthetic as object), recentResults: [row({ agent: { passRate: 1 } })] } as never} />);
      expect(screen.getByRole("columnheader", { name: "Pass rate" })).toBeInTheDocument();
    } finally {
      mockResults = [];
    }
  });

  it("has no Pass rate column for a synthetic monitor on another test type", async () => {
    mockResults = [row({})];
    try {
      render(<MonitorDetailClient monitor={synthetic} />);
      expect(screen.queryByRole("columnheader", { name: "Pass rate" })).toBeNull();
    } finally {
      mockResults = [];
    }
  });
});

describe("detail header and results table", () => {
  afterEach(() => {
    mockResults = [];
    mockPagination = null;
    mockFetching = false;
    mockPlaceholder = false;
    mockWindows = undefined;
  });
  const row = (id: string) => ({ id, monitorId: "m1", checkedAt: new Date().toISOString(), isUp: true, responseTimeMs: 40, location: null, details: null });

  it("wraps a long name and truncates a long target, with the full text in the title instead of cutting at 40 characters", () => {
    const name = "Checkout API production health check for the EU fulfillment region and partner integrations";
    const target = "https://checkout-api.example.test/v2/health/deep?include=db,cache,queue,partners";
    render(<MonitorDetailClient monitor={{ ...(monitor as object), name, target, url: target } as never} />);
    const title = screen.getByTestId("monitor-detail-name");
    expect(title).toHaveTextContent(name);
    expect(title).toHaveClass("line-clamp-2");
    expect(title).toHaveAttribute("title", name);
    expect(screen.getByTestId("monitor-detail-target")).toHaveClass("truncate");
    expect(screen.getByTestId("monitor-detail-target")).toHaveAttribute("title", target);
    expect(screen.getByTestId("monitor-detail-actions")).toHaveClass("lg:flex-nowrap");
    // A name that does not fit beside the actions gets its own line.
    expect(screen.getByTestId("monitor-detail-header").firstElementChild).not.toHaveClass("lg:flex-nowrap");
  });

  it("never queries maintenance windows in the notification view, which has no project context", () => {
    maintenanceQuery.mockClear();
    render(<MonitorDetailClient monitor={monitor} isNotificationView />);
    expect(maintenanceQuery).not.toHaveBeenCalled();
    render(<MonitorDetailClient monitor={monitor} />);
    expect(maintenanceQuery).toHaveBeenCalled();
  });

  it("names the icon-only actions for screen readers", () => {
    render(<MonitorDetailClient monitor={monitor} />);
    for (const name of ["Pause", "Edit", "Delete"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("shows an active maintenance window under the name", () => {
    mockWindows = [{ id: "w1", timezone: "UTC", occurrenceEndsAt: "2026-11-19T14:00:00.000Z" }];
    render(<MonitorDetailClient monitor={monitor} />);
    expect(screen.getByTestId("monitor-maintenance-status")).toHaveTextContent("In maintenance until 2026-11-19T14:00:00.000Z");
  });

  it("shows skeleton rows the size of the page on the first load, not a spinner", () => {
    mockFetching = true;
    render(<MonitorDetailClient monitor={monitor} />);
    const skeleton = screen.getAllByTestId("monitor-result-skeleton");
    expect(skeleton).toHaveLength(10);
    expect(skeleton[0].querySelectorAll("td")).toHaveLength(5);
    expect(screen.queryByText("Loading check results")).toBeNull();
  });

  it("shows skeleton rows while another page loads, but keeps the rows during a background refresh", () => {
    mockResults = [row("r1")];
    mockPagination = { total: 1, totalPages: 1 };
    mockFetching = true;
    mockPlaceholder = true;
    const { rerender } = render(<MonitorDetailClient monitor={monitor} />);
    expect(screen.getAllByTestId("monitor-result-skeleton")).toHaveLength(10);
    mockPlaceholder = false;
    rerender(<MonitorDetailClient monitor={monitor} />);
    expect(screen.queryByTestId("monitor-result-skeleton")).toBeNull();
    expect(screen.getAllByTestId("monitor-result-row")).toHaveLength(1);
  });

  it("shows the pager on a single page, so the height reserved for it is never empty", () => {
    mockResults = [row("r1")];
    mockPagination = { total: 1, totalPages: 1 };
    render(<MonitorDetailClient monitor={monitor} />);
    expect(screen.getByText("Page 1 of 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });
});

describe("time range", () => {
  afterEach(() => {
    mockHistory = undefined;
    mockSearch = "";
    window.history.replaceState(null, "", "/");
  });

  it("shows the range's totals under its name and switches range, keeping it in the URL", () => {
    mockHistory = history({
      summary: { totalChecks: 96, upChecks: 95, uptimePercentage: (95 / 96) * 100, avgResponseTimeMs: 240, p95ResponseTimeMs: 1500 },
    });
    render(<MonitorDetailClient monitor={monitor} />);
    expect(screen.getByText("Last 24 hours")).toBeInTheDocument();
    expect(screen.queryByText("Last 30 days")).toBeNull();
    expect(screen.getByTestId("range-stat-uptime")).toHaveTextContent("98.95%");
    expect(screen.getByTestId("range-stat-failed")).toHaveTextContent("1 of 96");
    expect(screen.getByText("240 ms")).toBeInTheDocument();
    expect(screen.getByText("1.50 s")).toBeInTheDocument();
    expect(historyArgs).toEqual(["m1", "24h", "all", true]);

    fireEvent.click(screen.getByRole("button", { name: "7d" }));
    expect(historyArgs).toEqual(["m1", "7d", "all", true]);
    expect(screen.getByRole("button", { name: "7d" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Last 7 days")).toBeInTheDocument();
    expect(window.location.search).toBe("?range=7d");

    fireEvent.click(screen.getByRole("button", { name: "24h" }));
    expect(window.location.search).toBe("");
  });

  it("lets the router see the range change, so its next refresh does not bring the old ?range= back", () => {
    // Next's patched replaceState ignores a call that carries its own state marker, and later rewrites the address from its stale copy.
    window.history.replaceState({ __NA: true }, "", "/?range=30d");
    const replaceState = jest.spyOn(window.history, "replaceState");
    try {
      mockHistory = history();
      mockSearch = "range=30d";
      render(<MonitorDetailClient monitor={monitor} />);
      fireEvent.click(screen.getByRole("button", { name: "7d" }));
      expect(window.location.search).toBe("?range=7d");
      expect(replaceState).toHaveBeenCalled();
      expect(replaceState.mock.calls.filter(([state]) => state?.__NA)).toEqual([]);
    } finally {
      replaceState.mockRestore();
    }
  });

  it("starts on the range from the URL", () => {
    mockHistory = history({ range: "30d", bucketMs: 6 * HOUR });
    mockSearch = "range=30d";
    render(<MonitorDetailClient monitor={monitor} />);
    expect(historyArgs[1]).toBe("30d");
    expect(screen.getByText("Last 30 days")).toBeInTheDocument();
    expect(availabilityProps?.description).toBe("Uptime per 6 hours, last 30 days");
  });

  it("marks empty buckets before the monitor existed or past retention, never as down", () => {
    const now = Date.now();
    const bucketMs = 2 * HOUR;
    const start = Math.floor((now - 7 * 24 * HOUR) / bucketMs) * bucketMs;
    mockHistory = history({
      range: "7d",
      bucketMs,
      retainedFrom: start + 2 * bucketMs,
      buckets: [0, 1, 2, 3, 4].map((i) => ({ t: start + i * bucketMs, total: i === 4 ? 3 : 0, up: i === 4 ? 2 : 0, avgMs: null })),
    });
    mockSearch = "range=7d";
    render(<MonitorDetailClient monitor={{ ...(monitor as object), createdAt: new Date(start + bucketMs).toISOString() } as never} />);
    expect(availabilityProps?.data.map((point) => point.outside)).toEqual(["created", "retention", undefined, undefined, undefined]);
    expect(screen.getByText(/are no longer kept/)).toBeInTheDocument();
  });

  it("puts the range switch in the availability card header", () => {
    mockHistory = history();
    render(<MonitorDetailClient monitor={monitor} />);
    expect(screen.getAllByRole("group", { name: "Time range" })).toHaveLength(1);
    const header = render(<>{(availabilityProps as { headerActions?: React.ReactNode } | null)?.headerActions}</>);
    expect(within(header.container).getByRole("group", { name: "Time range" })).toBeInTheDocument();
  });

  it("keeps the latest check's response time for a single location, with no average hint", () => {
    mockHistory = history();
    const row = { id: "r1", monitorId: "m1", checkedAt: new Date().toISOString(), isUp: true, status: "up", responseTimeMs: 120, location: "us-east", executionGroupId: "g1" };
    render(<MonitorDetailClient monitor={{ ...(monitor as object), config: { locationConfig: { enabled: true, locations: ["us-east"] } }, recentResults: [row] } as never} />);
    expect(screen.getByTestId("monitor-stat-resp-time")).toHaveTextContent("120 ms");
    expect(screen.queryByTestId("monitor-stat-resp-time-hint")).toBeNull();
  });

  it("averages the latest cycle's up results across locations and lists each one", async () => {
    mockHistory = history();
    const now = Date.now();
    const row = (location: string, msAgo: number, responseTimeMs: number | null, executionGroupId: string, isUp = true) => ({
      id: `${location}-${executionGroupId}`, monitorId: "m1", checkedAt: new Date(now - msAgo).toISOString(),
      isUp, status: isUp ? "up" : "down", responseTimeMs, location, executionGroupId,
    });
    const multi = {
      ...(monitor as object),
      config: { locationConfig: { enabled: true, locations: ["eu-central", "us-east", "asia-pacific"] } },
      recentResults: [
        row("asia-pacific", 1_000, 483, "g2"),
        row("us-east", 2_000, 227, "g2"),
        row("eu-central", 3_000, 63, "g2"),
        row("eu-central", 5 * 60_000, 100, "g1"),
      ],
    } as never;
    render(<MonitorDetailClient monitor={multi} />);
    expect(screen.getByTestId("monitor-stat-resp-time")).toHaveTextContent("258 ms");
    expect(screen.getByTestId("monitor-stat-resp-time-hint")).toHaveTextContent("avg of 3 locations");
    fireEvent.focus(screen.getByText("258 ms"));
    expect(await screen.findByText("Eu Central")).toBeInTheDocument();
    expect(screen.getByText("63 ms")).toBeInTheDocument();
    expect(screen.getByText("Us East")).toBeInTheDocument();
    expect(screen.getByText("227 ms")).toBeInTheDocument();
    expect(screen.getByText("Asia Pacific")).toBeInTheDocument();
    expect(screen.getByText("483 ms")).toBeInTheDocument();
    // An older cycle's result is in neither the average nor the list.
    expect(screen.queryByText("100 ms")).toBeNull();
  });

  it("shows the dash when every location in the latest cycle is down", () => {
    mockHistory = history();
    const now = Date.now();
    const row = (location: string, msAgo: number) => ({ id: location, monitorId: "m1", checkedAt: new Date(now - msAgo).toISOString(), isUp: false, status: "down", responseTimeMs: null, location, executionGroupId: "g2" });
    render(<MonitorDetailClient monitor={{ ...(monitor as object), config: { locationConfig: { enabled: true, locations: ["eu-central", "us-east"] } }, recentResults: [row("eu-central", 1_000), row("us-east", 2_000)] } as never} />);
    expect(screen.getByTestId("monitor-stat-resp-time")).toHaveTextContent("—");
    expect(screen.queryByTestId("monitor-stat-resp-time-hint")).toBeNull();
  });

  it("shows a dash with an explanation for the range stats when the range fails to load", () => {
    mockHistory = undefined;
    mockHistoryError = new Error("boom");
    try {
      render(<MonitorDetailClient monitor={monitor} />);
      expect(screen.getByTestId("range-stat-uptime")).toHaveTextContent("—");
      fireEvent.focus(screen.getByTestId("range-stat-uptime").querySelector("span[tabindex]")!);
      expect(screen.getAllByText(/Couldn't load the totals/).length).toBeGreaterThan(0);
    } finally {
      mockHistoryError = null;
    }
  });

  it("never shows the previous range's totals under the new range after a failed switch", () => {
    // The 24h data is still in place while the 7d request failed.
    mockHistory = history({ summary: { totalChecks: 4, upChecks: 4, uptimePercentage: 100, avgResponseTimeMs: 100, p95ResponseTimeMs: null } });
    mockHistoryError = new Error("boom");
    try {
      mockSearch = "range=7d";
      render(<MonitorDetailClient monitor={monitor} />);
      expect(screen.getByTestId("range-stat-uptime")).toHaveTextContent("—");
      fireEvent.focus(screen.getByTestId("range-stat-uptime").querySelector("span[tabindex]")!);
      expect(screen.getAllByText(/Couldn't load the totals/).length).toBeGreaterThan(0);
    } finally {
      mockHistoryError = null;
    }
  });

  it("shows the selected location's own last check, not the monitor-wide one", () => {
    const result = (location: string, msAgo: number) => ({ id: location, monitorId: "m1", checkedAt: new Date(Date.now() - msAgo).toISOString(), isUp: true, responseTimeMs: 100, location, status: "up" });
    render(<MonitorDetailClient monitor={{ ...(monitor as object), status: "up", lastCheckedAt: new Date(Date.now() - 20_000).toISOString(), recentResults: [result("us-east", 20_000), result("eu-central", 2 * 3_600_000)] } as never} />);
    expect(screen.getByTestId("monitor-stat-last-checked")).toHaveTextContent(/\d+s ago/);
    act(() => (locationFilterProps as unknown as { onLocationChange: (code: string) => void }).onLocationChange("eu-central"));
    expect(screen.getByTestId("monitor-stat-last-checked")).toHaveTextContent(/2h/);
  });

  it("hides the range group and switch in the notification view", () => {
    render(<MonitorDetailClient monitor={monitor} isNotificationView />);
    expect(screen.queryByTestId("range-stat-uptime")).toBeNull();
    expect(screen.queryByRole("group", { name: "Time range" })).toBeNull();
  });

  it("shows how long it has been up, or since when it is down, and when it was last checked", () => {
    const base = { ...(monitor as object), lastCheckedAt: new Date(Date.now() - 20_000).toISOString() };
    const { unmount } = render(<MonitorDetailClient monitor={{ ...base, status: "up", lastStatusChangeAt: new Date(Date.now() - (3 * 24 + 4) * 3_600_000).toISOString() } as never} />);
    expect(screen.getByTestId("monitor-stat-status-hint")).toHaveTextContent("for 3d 4h");
    expect(screen.getByText("Last checked")).toBeInTheDocument();
    expect(screen.getByTestId("monitor-stat-last-checked")).toHaveTextContent(/\d+s ago/);
    unmount();
    render(<MonitorDetailClient monitor={{ ...base, status: "down", lastStatusChangeAt: new Date().toISOString() } as never} />);
    expect(screen.getByTestId("monitor-stat-status-hint")).toHaveTextContent(/^since \d{1,2}:\d{2} [AP]M$/);
  });

  it("titles the response chart by what the monitor type measures", () => {
    const titles: Record<string, string> = { http_request: "Response time", website: "Response time", ping_host: "Latency", port_check: "Connect time", synthetic_test: "Run duration", mcp_server: "Response time" };
    for (const [type, title] of Object.entries(titles)) {
      const { unmount } = render(<MonitorDetailClient monitor={{ ...(monitor as object), type } as never} />);
      expect((chartProps as unknown as { title?: string })?.title).toBe(title);
      unmount();
    }
  });

  it("passes the maintenance spans of the range to both charts", () => {
    mockHistory = history({ maintenance: [{ start: 1, end: 2 }] });
    render(<MonitorDetailClient monitor={monitor} />);
    expect((chartProps as unknown as { maintenance?: unknown })?.maintenance).toEqual([{ start: 1, end: 2 }]);
    expect((availabilityProps as unknown as { maintenance?: unknown })?.maintenance).toEqual([{ start: 1, end: 2 }]);
  });

  it("offers a retry on the check results table when loading fails", () => {
    mockResults = [];
    mockResultsError = new Error("x");
    mockRefetch.mockClear();
    try {
      render(<MonitorDetailClient monitor={monitor} />);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(mockRefetch).toHaveBeenCalled();
    } finally {
      mockResultsError = null;
    }
  });

  it("keeps the notification view on the latest checks, without the range switch", () => {
    mockHistory = history({ buckets: [{ t: Date.now() - HOUR, total: 4, up: 4, avgMs: 100 }] });
    const row = { id: "r1", monitorId: "m1", checkedAt: new Date().toISOString(), isUp: false, status: "down", responseTimeMs: 50, location: null };
    render(<MonitorDetailClient monitor={{ ...(monitor as object), recentResults: [row] } as never} isNotificationView />);
    expect(screen.queryByRole("group", { name: "Time range" })).toBeNull();
    expect(availabilityProps?.data).toEqual([expect.objectContaining({ total: 1, up: 0 })]);
    expect(availabilityProps?.description).toBe("Latest 1 checks");
    expect(historyArgs[3]).toBe(false);
    expect(chartProps?.data[0]).toEqual(expect.objectContaining({ time: 50 }));
  });

  it("hides totals of a previous range or location while the next loads", () => {
    mockHistory = history({ summary: { totalChecks: 4, upChecks: 4, uptimePercentage: 100, avgResponseTimeMs: 100, p95ResponseTimeMs: null } });
    mockHistoryStale = true;
    try {
      render(<MonitorDetailClient monitor={monitor} />);
      // The old totals stay hidden and the loading bar shows, never a dash.
      for (const id of ["range-stat-uptime", "range-stat-failed"]) {
        expect(screen.getByTestId(id)).not.toHaveTextContent("—");
        expect(screen.getByTestId(id).querySelector('[aria-label="Loading"]')).not.toBeNull();
      }
      expect(screen.getByTestId("range-stat-uptime")).not.toHaveTextContent("100");
    } finally {
      mockHistoryStale = false;
    }
  });

  it("labels the bars with the range they show while another range loads", () => {
    mockHistory = history({ range: "24h" });
    mockHistoryStale = true;
    window.history.replaceState(null, "", "/?range=7d");
    try {
      render(<MonitorDetailClient monitor={monitor} />);
      expect(availabilityProps?.description).toMatch(/last 24 hours/i);
    } finally {
      mockHistoryStale = false;
    }
  });

  it("keeps the heartbeat on its latest pings, without the range switch", () => {
    render(<MonitorDetailClient monitor={{ ...(monitor as object), type: "heartbeat", recentResults: [] } as never} />);
    expect(historyArgs[3]).toBe(false);
    expect(screen.queryByRole("group", { name: "Time range" })).toBeNull();
  });
});

describe("Check now and the open incident", () => {
  const incident = (extra: object = {}) => ({ id: "i1", title: "Site is down", severity: "sev2", assignee: null, ...extra });
  const show = (extra: object = {}, props: object = {}) => render(<MonitorDetailClient monitor={{ ...(monitor as object), ...extra } as never} {...props} />);
  afterEach(() => { mockCanEdit = true; });

  it("offers Check now to people who may update the monitor", () => {
    show();
    expect(screen.getByRole("button", { name: "Check now" })).toBeEnabled();
  });

  it("reloads the page's monitor data once the new result is in", async () => {
    jest.useFakeTimers();
    let reads = 0;
    global.fetch = jest.fn(async (url: string) => ({
      ok: true,
      json: async () => ({ data: url.includes("/results") && reads++ ? [{ checkedAt: "2026-12-01T00:00:00Z" }] : [] }),
    })) as never;
    try {
      show();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check now" })));
      invalidateQueries.mockClear();
      mockRefresh.mockClear();
      await act(() => jest.advanceTimersByTimeAsync(3_000));
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      expect(invalidateQueries).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["monitor-results", "m1"] }));
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ["a viewer", {}, false],
    ["a heartbeat", { type: "heartbeat" }, true],
  ])("leaves Check now out for %s", (_who, extra, canEdit) => {
    mockCanEdit = canEdit;
    show(extra);
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
  });

  it.each([{ status: "paused" }, { enabled: false }])("says why a paused monitor (%p) cannot be checked, and stays focusable", (extra) => {
    show(extra);
    const button = screen.getByRole("button", { name: "Check now" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    expect(button).toHaveAccessibleDescription("This monitor is paused. Resume it first.");
  });

  it("offers Declare incident when none is open", () => {
    show({ openIncidents: [] });
    expect(screen.getByRole("button", { name: "Declare incident" })).toBeInTheDocument();
  });

  it("links the open incident in place of Declare incident", () => {
    show({ openIncidents: [incident({ assignee: { id: "u1", name: "Ada Lovelace", image: null } })] });
    expect(screen.queryByRole("button", { name: "Declare incident" })).toBeNull();
    expect(screen.getByRole("link", { name: /sev2\s*Site is down/i })).toHaveAttribute("href", "/incidents/i1");
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.queryByText(/more/)).toBeNull();
  });

  it("shows the first of several and links the rest to the list", () => {
    show({ openIncidents: [incident(), incident({ id: "i2", title: "Second" }), incident({ id: "i3", title: "Third" })] });
    expect(screen.getByRole("link", { name: /Site is down/ })).toBeInTheDocument();
    expect(screen.getByText("Unassigned")).toBeInTheDocument();
    expect(screen.queryByText("Second")).toBeNull();
    expect(screen.getByRole("link", { name: "+2 more" })).toHaveAttribute("href", "/incidents");
  });

  it("shows neither to someone who may not view incidents", () => {
    show({ openIncidents: null });
    expect(screen.queryByRole("button", { name: "Declare incident" })).toBeNull();
    expect(screen.queryByTestId("monitor-open-incident")).toBeNull();
  });
});

describe("the When it fails line", () => {
  it.each(["website", "http_request", "ping_host", "port_check", "synthetic_test", "heartbeat", "mcp_server"])("is the last thing in the header card of a %s monitor", (type) => {
    render(<MonitorDetailClient monitor={{ ...(monitor as object), type } as never} />);
    expect(screen.getByTestId("monitor-detail-header").lastElementChild).toBe(screen.getByTestId("when-it-fails-line"));
  });

  it("is not in the notification view, which has no project context", () => {
    render(<MonitorDetailClient monitor={monitor} isNotificationView />);
    expect(screen.queryByTestId("when-it-fails-line")).toBeNull();
  });

  it("leaves out incidents for someone who may not see them", () => {
    const line = (openIncidents?: unknown) => render(<MonitorDetailClient monitor={{ ...(monitor as object), openIncidents } as never} />);
    const { unmount } = line(null);
    expect(screen.getByTestId("when-it-fails-line")).toHaveTextContent('"mayViewIncidents":false');
    unmount();
    line([]);
    expect(screen.getByTestId("when-it-fails-line")).toHaveTextContent('"mayViewIncidents":true');
  });
});
