import { fireEvent, render, screen } from "@testing-library/react";
import { collapseQuietDays, PublicStatusPage } from "./public-status-page";
import { getTranslations } from "@/lib/status-page-translations";


jest.mock("./subscribe-dialog", () => ({ SubscribeDialog: () => null }));
jest.mock("./use-status-page-favicon", () => ({ useStatusPageFavicon: jest.fn() }));
const page = { id: "page", name: "Status", subdomain: "subdomain", status: "published", pageDescription: null, headline: null, supportUrl: null, createdAt: new Date(), updatedAt: new Date(), cssGreens: null, cssYellows: null, cssOranges: null, cssBlues: null, cssReds: null, faviconLogo: null, transactionalLogo: null, language: "en" };
const component = { id: "public", name: "Public API", description: null, status: "operational" as const, showcase: true, onlyShowIfDegraded: false };

it("ignores hidden outages in banner and hides healthy degraded-only components", () => {
  render(<PublicStatusPage statusPage={page} components={[component, { ...component, id: "internal", name: "Internal database", status: "major_outage", showcase: false }, { ...component, id: "conditional", name: "Conditional component", onlyShowIfDegraded: true }]} incidents={[]} idOrSubdomain="page" />);
  expect(screen.getByText(getTranslations("en").allSystemsOperational)).toBeInTheDocument();
  expect(screen.queryByText("Internal database")).not.toBeInTheDocument();
  expect(screen.queryByText("Conditional component")).not.toBeInTheDocument();
});

it("shows check-based uptime without incidents and supports Arabic direction", () => {
  const { container } = render(<PublicStatusPage statusPage={{ ...page, language: "ar" }} components={[{ ...component, monitored: true, dailyMetrics: [{ date: new Date().toISOString().slice(0, 10), totalChecks: 100, successfulChecks: 99 }] }]} incidents={[]} idOrSubdomain="page" />);
  expect(screen.getByText(/99\.00%/)).toBeInTheDocument();
  expect(container.firstChild).toHaveAttribute("dir", "rtl");
});

it("treats a regional Arabic code as Arabic and an unknown code as English", () => {
  const regional = render(<PublicStatusPage statusPage={{ ...page, language: "ar-SA" }} components={[component]} incidents={[]} idOrSubdomain="page" />);
  expect(regional.container.firstChild).toHaveAttribute("dir", "rtl");
  expect(regional.container.firstChild).toHaveAttribute("lang", "ar");
  regional.unmount();
  const unknown = render(<PublicStatusPage statusPage={{ ...page, language: "he" }} components={[component]} incidents={[]} idOrSubdomain="page" />);
  expect(unknown.container.firstChild).toHaveAttribute("dir", "ltr");
  expect(unknown.container.firstChild).toHaveAttribute("lang", "en");
});

it("renders the maintenance window of a scheduled incident", () => {
  const incident = { id: "m1", name: "DB upgrade", status: "scheduled" as const, impact: "none" as const, createdAt: new Date(), resolvedAt: null, latestUpdate: null, scheduledFor: new Date("2030-01-05T02:00:00Z"), scheduledUntil: new Date("2030-01-05T04:00:00Z") };
  render(<PublicStatusPage statusPage={page} components={[component]} incidents={[incident]} idOrSubdomain="page" />);
  expect(screen.getByText(/Jan 5, 2030, 2:00\s–\s4:00\sAM\sUTC/)).toBeInTheDocument();
});

const t = getTranslations("en");
const incident = (over: Record<string, unknown>) => ({ id: "i1", name: "Login failures", status: "investigating" as const, impact: "major" as const, createdAt: new Date(), resolvedAt: null, latestUpdate: null, ...over });
const daysAgo = (n: number) => new Date(Date.now() - n * 86400000);

describe("active incidents", () => {
  it("lists an old unresolved incident above the components, not under Past Incidents", () => {
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[incident({ createdAt: daysAgo(120) })]} idOrSubdomain="page" />);
    const active = screen.getByTestId("active-incidents");
    expect(active).toHaveTextContent("Login failures");
    expect(screen.getAllByText("Login failures")).toHaveLength(1);
    expect(active.compareDocumentPosition(screen.getByText("Public API")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("does not render the block for resolved incidents, which stay in Past Incidents", () => {
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[incident({ status: "resolved", resolvedAt: new Date() })]} idOrSubdomain="page" />);
    expect(screen.queryByTestId("active-incidents")).not.toBeInTheDocument();
    expect(screen.getByText("Login failures")).toBeInTheDocument();
  });

  it("lists an incident opened before the 90 days but resolved inside them, on its resolved day", () => {
    render(<PublicStatusPage statusPage={{ ...page, createdAt: daysAgo(200) }} components={[component]} incidents={[incident({ status: "resolved", createdAt: daysAgo(120), resolvedAt: daysAgo(5) })]} idOrSubdomain="page" />);
    const heading = screen.getByText("Login failures").closest(".pb-5")?.querySelector("h3")?.textContent;
    const day = (d: Date) => new Intl.DateTimeFormat("en-US", { weekday: "long", year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }).format(d);
    expect(heading).toBe(day(daysAgo(5)));
  });

  it("lists past maintenance on the day it ran, not the day it was announced, and cancelled maintenance on the day it was cancelled", () => {
    const day = (d: Date) => new Intl.DateTimeFormat("en-US", { weekday: "long", year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }).format(d);
    const maintenance = (over: Record<string, unknown>) => incident({ status: "resolved", impact: "none", createdAt: daysAgo(20), ...over });
    render(<PublicStatusPage statusPage={{ ...page, createdAt: daysAgo(200) }} components={[component]} incidents={[
      maintenance({ id: "ran", name: "DB upgrade", scheduledFor: daysAgo(5), scheduledUntil: daysAgo(4), resolvedAt: daysAgo(4) }),
      maintenance({ id: "cancelled", name: "Cable move", scheduledFor: daysAgo(-3), scheduledUntil: daysAgo(-4), resolvedAt: daysAgo(10) }),
    ]} idOrSubdomain="page" />);
    const heading = (name: string) => screen.getByText(name).closest(".pb-5")?.querySelector("h3")?.textContent;
    expect(heading("DB upgrade")).toBe(day(daysAgo(5)));
    expect(heading("Cable move")).toBe(day(daysAgo(10)));
  });

  it("lists an outage from before the page was made, added to it later", () => {
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[incident({ status: "resolved", createdAt: daysAgo(3), resolvedAt: daysAgo(2.9) })]} idOrSubdomain="page" />);
    expect(screen.getByText("Login failures")).toBeInTheDocument();
  });

  it("never says all systems operational while a non-maintenance incident is open", () => {
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[incident({ impact: "critical" })]} idOrSubdomain="page" />);
    expect(screen.queryByText(t.allSystemsOperational)).not.toBeInTheDocument();
    expect(screen.getByText(t.majorOutage)).toBeInTheDocument();
  });

  it("takes the worst of component status and incident impact, and ignores impact none", () => {
    const { unmount } = render(<PublicStatusPage statusPage={page} components={[{ ...component, status: "partial_outage" as const }]} incidents={[incident({ impact: "critical" })]} idOrSubdomain="page" />);
    expect(screen.getByText(t.majorOutage)).toBeInTheDocument();
    unmount();
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[incident({ impact: "none" })]} idOrSubdomain="page" />);
    expect(screen.getByText(t.allSystemsOperational)).toBeInTheDocument();
    expect(screen.getByTestId("active-incidents")).toBeInTheDocument();
  });

  it("lists future maintenance under Scheduled Maintenance, not Active Incidents, without degrading the banner", () => {
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[incident({ name: "DB upgrade", status: "scheduled", impact: "none", scheduledFor: new Date("2030-01-05T02:00:00Z"), scheduledUntil: new Date("2030-01-05T04:00:00Z") })]} idOrSubdomain="page" />);
    expect(screen.queryByTestId("active-incidents")).not.toBeInTheDocument();
    expect(screen.getByTestId("upcoming-maintenance")).toHaveTextContent("DB upgrade");
    expect(screen.getByText(t.allSystemsOperational)).toBeInTheDocument();
  });

  it("does not claim no incidents today while one is active", () => {
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[incident({})]} idOrSubdomain="page" />);
    expect(screen.queryByText(new RegExp(t.noIncidentsReported))).not.toBeInTheDocument();
  });
});

describe("past incidents history", () => {
  it("only spans the days since the page was created", () => {
    render(<PublicStatusPage statusPage={{ ...page, createdAt: daysAgo(2) }} components={[component]} incidents={[]} idOrSubdomain="page" />);
    // Today, then the two quiet days before it merged into one row.
    expect(screen.getAllByText(new RegExp(t.noIncidentsReported))).toHaveLength(2);
  });

  it("collapses quiet days before paging, so an incident 40 days back is on the first page", () => {
    const old = incident({ name: "Old outage", status: "resolved", createdAt: daysAgo(40), resolvedAt: daysAgo(40) });
    render(<PublicStatusPage statusPage={{ ...page, createdAt: daysAgo(100) }} components={[component]} incidents={[old]} idOrSubdomain="page" />);
    expect(screen.getByText("Old outage")).toBeInTheDocument();
    // Today, quiet run, incident day, quiet run.
    expect(screen.getAllByText(new RegExp(t.noIncidentsReported))).toHaveLength(3);
  });
});

describe("past incidents use the page's time zone for the date headings", () => {
  // 24 Nov in UTC, Kolkata and New York; the incident times below are on 23 Nov in the page zones that matter.
  const readAt = "2026-11-24T05:00:00.000Z";
  const createdAt = new Date("2026-11-01T00:00:00Z");
  const resolvedIncident = (at: string) => ({ id: "r1", name: "API latency", status: "resolved" as const, impact: "major" as const, createdAt: new Date(at), resolvedAt: new Date(at), latestUpdate: null });
  const dayHeading = (label: string) => screen.getByText(label).closest("div");

  beforeEach(() => jest.useFakeTimers({ now: new Date(readAt), advanceTimers: true }));
  afterEach(() => jest.useRealTimers());

  it("keeps a 21:16 UTC incident under Nov 23 on a UTC page, not the viewer's Nov 24", () => {
    render(<PublicStatusPage statusPage={{ ...page, createdAt, timezone: "UTC" }} components={[component]} incidents={[resolvedIncident("2026-11-23T21:16:00Z")]} idOrSubdomain="page" readAt={readAt} />);
    expect(dayHeading("Monday, Nov 23, 2026")).toHaveTextContent("API latency");
  });

  it("uses a non-UTC page zone near midnight: 23:30 in New York is still Nov 23", () => {
    render(<PublicStatusPage statusPage={{ ...page, createdAt, timezone: "America/New_York" }} components={[component]} incidents={[resolvedIncident("2026-11-24T04:30:00Z")]} idOrSubdomain="page" readAt={readAt} />);
    expect(dayHeading("Monday, Nov 23, 2026")).toHaveTextContent("API latency");
    expect(dayHeading("Tuesday, Nov 24, 2026")).not.toHaveTextContent("API latency");
  });
});

describe("branding colours", () => {
  const render2 = (over: Record<string, unknown>) => render(<PublicStatusPage statusPage={{ ...page, ...over }} components={[component]} incidents={[]} idOrSubdomain="page" />);

  it("applies a custom background and font, and the no-data colour", () => {
    const { container } = render2({ cssBodyBackgroundColor: "#112233", cssFontColor: "#eeeeee", cssNoData: "#778899" });
    const root = container.firstChild as HTMLElement;
    expect(root).toHaveAttribute("data-sp-branded");
    expect(root.style.backgroundColor).toBe("rgb(17, 34, 51)");
    expect(root.style.color).toBe("rgb(238, 238, 238)");
    expect(container.querySelector('[style*="rgb(119, 136, 153)"]')).not.toBeNull();
  });

  it("falls back to readable text when the configured pair has poor contrast", () => {
    const { container } = render2({ cssBodyBackgroundColor: "#111111", cssFontColor: "#222222" });
    expect((container.firstChild as HTMLElement).style.color).toBe("rgb(255, 255, 255)");
  });

  it("keeps the theme when only schema defaults are stored", () => {
    const { container } = render2({ cssBodyBackgroundColor: "#ffffff", cssFontColor: "#333333", cssNoData: "#bdc3c7" });
    expect(container.firstChild).not.toHaveAttribute("data-sp-branded");
  });
});

it("does not claim all systems operational when every component stopped reporting", () => {
  render(<PublicStatusPage statusPage={page} components={[{ ...component, noRecentData: true }]} incidents={[]} idOrSubdomain="page" />);
  expect(screen.queryByText(t.allSystemsOperational)).not.toBeInTheDocument();
  expect(screen.getAllByText(t.noRecentData).length).toBeGreaterThan(0);
});

it("an open incident still outranks stale components", () => {
  render(<PublicStatusPage statusPage={page} components={[{ ...component, noRecentData: true }]}
    incidents={[incident({ impact: "critical", status: "investigating" })]} idOrSubdomain="page" />);
  expect(screen.getByText(t.majorOutage)).toBeInTheDocument();
});

describe("uptime explanation and banner", () => {
  const today = new Date().toISOString().slice(0, 10);
  const metrics = [{ date: today, totalChecks: 100, successfulChecks: 95 }];

  it("shows a legend of the colours on screen, the days the uptime covers and when the page was read", () => {
    render(<PublicStatusPage statusPage={page} components={[{ ...component, monitored: true, dailyMetrics: metrics }]} incidents={[]} idOrSubdomain="page" />);
    const legend = screen.getByTestId("uptime-legend");
    for (const label of [t.operational, t.legendSomeDowntime, t.legendNoData]) expect(legend).toHaveTextContent(label);
    expect(legend).not.toHaveTextContent(t.legendDown);
    expect(screen.getByText(/1 of 90 days with data/)).toBeInTheDocument();
    expect(screen.getByTestId("status-updated-at")).toHaveTextContent(/^Updated \d{2}:\d{2}/);
  });

  it("darkens the default green banner just enough for white text", () => {
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[]} idOrSubdomain="page" />);
    const banner = screen.getByText(t.allSystemsOperational).closest("[style]");
    expect(banner).toHaveStyle({ color: "#ffffff" });
    expect(banner?.parentElement).toHaveStyle({ backgroundColor: "#1e874b" });
  });

  it("manual components are green since the page started and coloured by incidents, with no monitors involved", () => {
    // Fixed times: the one-hour outage stays inside one UTC day whenever the suite runs.
    const started = new Date("2026-11-12T12:00:00Z");
    const incident = { id: "i1", name: "Login errors", status: "resolved" as const, impact: "critical" as const, createdAt: new Date("2026-11-20T10:00:00Z"), resolvedAt: new Date("2026-11-20T11:00:00Z"), latestUpdate: null, affectedComponents: [{ id: "public", name: "Public API" }] };
    render(<PublicStatusPage statusPage={page} components={[{ ...component, createdAt: started }]} incidents={[incident]} idOrSubdomain="page" readAt="2026-11-22T12:00:00Z" />);
    const legend = screen.getByTestId("uptime-legend");
    expect(legend).toHaveTextContent(t.operational);
    expect(legend).toHaveTextContent(t.legendDown);
    expect(legend).toHaveTextContent(t.legendNoData);
    expect(screen.getByText(/% uptime/)).not.toHaveTextContent(/^100\.00%/);
    expect(screen.getByText(/11 of 90 days with data/)).toBeInTheDocument();
  });

  it("says no incidents reported today without a capitalised Today", () => {
    render(<PublicStatusPage statusPage={page} components={[component]} incidents={[]} idOrSubdomain="page" />);
    expect(screen.getByText(t.noIncidentsReportedToday)).toBeInTheDocument();
    expect(screen.queryByText(/reported Today/)).not.toBeInTheDocument();
  });
});

it("draws the bars from the server's read time, so a render after midnight UTC shows the same days", () => {
  render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date("2026-11-01T00:00:00Z") }} components={[{ ...component, createdAt: new Date("2026-11-01T00:00:00Z") }]} incidents={[]} idOrSubdomain="page" readAt="2026-11-10T23:59:00Z" />);
  expect(screen.getByText(/10 of 90 days with data/)).toBeInTheDocument();
});

it("puts an incident on the bar of the day the page's zone names", () => {
  // 20:00 UTC on 22 Nov is already 23 Nov in Tokyo, so the last bar is the 23rd, not the 22nd.
  const readAt = "2026-11-22T20:00:00Z";
  const incident = { id: "r1", name: "API latency", status: "resolved" as const, impact: "major" as const, createdAt: new Date("2026-11-05T21:16:00Z"), resolvedAt: new Date("2026-11-05T23:00:00Z"), latestUpdate: null, affectedComponents: [{ id: "public", name: "Public API" }] };
  const { container } = render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date("2026-11-01T00:00:00Z"), timezone: "Asia/Tokyo" }} components={[component]} incidents={[incident]} idOrSubdomain="page" readAt={readAt} />);
  const bars = [...container.querySelectorAll("[data-date]")];
  expect(bars.at(-1)).toHaveAttribute("data-date", "2026-11-23");
  // 06:16 on the 6th in Tokyo: the bar the past-incidents list files it under.
  fireEvent.mouseEnter(bars.find((bar) => bar.getAttribute("data-date") === "2026-11-06")!);
  expect(screen.getByText("Nov 6, 2026")).toBeInTheDocument();
  // Once in the bar tooltip, once in the past incidents list.
  expect(screen.getAllByText("API latency")).toHaveLength(2);
});


it("makes the uptime bars one tab stop with arrow-key navigation and descriptive labels", () => {
  const { container } = render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date("2026-11-01T00:00:00Z") }} components={[component]} incidents={[]} idOrSubdomain="page" readAt="2026-11-22T20:00:00Z" />);
  const bars = [...container.querySelectorAll<HTMLElement>("[data-date]")];
  expect(bars.filter((bar) => bar.tabIndex === 0)).toHaveLength(1);
  expect(bars.at(-1)).toHaveAttribute("tabindex", "0");
  expect(bars.at(-1)).toHaveAttribute("role", "img");
  expect(bars[bars.length - 12].getAttribute("aria-label")).toMatch(/Nov \d+, 2026, .+/);
  const last = bars.at(-1)!;
  last.focus();
  fireEvent.keyDown(last, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(bars.at(-2));
  expect(bars.at(-2)).toHaveAttribute("tabindex", "0");
  expect(last).toHaveAttribute("tabindex", "-1");
});

it("opens the uptime bar details on keyboard focus and tap, not only on hover", () => {
  const { container } = render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date("2026-11-01T00:00:00Z") }} components={[component]} incidents={[]} idOrSubdomain="page" readAt="2026-11-22T20:00:00Z" />);
  const bar = container.querySelector('[data-date="2026-11-06"]') as HTMLElement;
  fireEvent.focus(bar);
  expect(screen.getByText("Nov 6, 2026")).toBeInTheDocument();
  fireEvent.blur(bar);
  expect(screen.queryByText("Nov 6, 2026")).not.toBeInTheDocument();
  fireEvent.click(bar);
  expect(screen.getByText("Nov 6, 2026")).toBeInTheDocument();
  // Moving the pointer over and off a focused bar keeps its details open.
  fireEvent.focus(bar);
  fireEvent.mouseEnter(bar);
  fireEvent.mouseLeave(bar);
  expect(screen.getByText("Nov 6, 2026")).toBeInTheDocument();
  // Focus moving to another bar while the pointer rests on this one shows the focused day.
  const prev = container.querySelector('[data-date="2026-11-05"]') as HTMLElement;
  fireEvent.mouseEnter(bar);
  fireEvent.focus(prev);
  expect(screen.getByText("Nov 5, 2026")).toBeInTheDocument();
  expect(screen.queryByText("Nov 6, 2026")).not.toBeInTheDocument();
});

it("says UTC in a monitored bar's spoken label on a page in another zone", () => {
  const monitored = { ...component, monitored: true, dailyMetrics: [{ date: "2026-11-22", totalChecks: 10, successfulChecks: 10 }] };
  const { container } = render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date("2026-11-01T00:00:00Z"), timezone: "Asia/Tokyo" }} components={[monitored]} incidents={[]} idOrSubdomain="page" readAt="2026-11-22T20:00:00Z" />);
  const bars = [...container.querySelectorAll("[data-date]")];
  expect(bars.at(-1)!.getAttribute("aria-label")).toMatch(/^Nov 22, 2026 \(UTC\), /);
});

it("keeps a monitored component's bars on UTC days, so today's live checks are on the last bar", () => {
  // 20:00 UTC on 22 Nov is the 23rd in Tokyo, but check aggregates are UTC days: the last monitored bar is the 22nd.
  const readAt = "2026-11-22T20:00:00Z";
  const monitored = { ...component, monitored: true, dailyMetrics: [{ date: "2026-11-22", totalChecks: 10, successfulChecks: 10 }] };
  const { container } = render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date("2026-11-01T00:00:00Z"), timezone: "Asia/Tokyo" }} components={[monitored]} incidents={[]} idOrSubdomain="page" readAt={readAt} />);
  const bars = [...container.querySelectorAll("[data-date]")];
  expect(bars.at(-1)).toHaveAttribute("data-date", "2026-11-22");
});

it("labels a monitored bar's date as UTC on a page in another zone", () => {
  const readAt = "2026-11-22T20:00:00Z";
  const monitored = { ...component, monitored: true, dailyMetrics: [{ date: "2026-11-22", totalChecks: 10, successfulChecks: 10 }] };
  const { container } = render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date("2026-11-01T00:00:00Z"), timezone: "Asia/Tokyo" }} components={[monitored]} incidents={[]} idOrSubdomain="page" readAt={readAt} />);
  const bars = [...container.querySelectorAll("[data-date]")];
  fireEvent.mouseEnter(bars.at(-1)!);
  expect(screen.getByText(/Nov 22, 2026\s*\(UTC\)/)).toBeInTheDocument();
});

it("shows running maintenance as maintenance in the list, not as an impact level or a fix being monitored", () => {
  const start = new Date(Date.now() - 600000);
  const maintenance = incident({ id: "m9", name: "Deploy", status: "monitoring", impact: "minor", scheduledFor: start, scheduledUntil: new Date(start.getTime() + 3600000) });
  render(<PublicStatusPage statusPage={page} components={[component]} incidents={[maintenance]} idOrSubdomain="page" />);
  expect(screen.getAllByText(t.legendMaintenance).length).toBeGreaterThan(0);
  expect(screen.getAllByText(t.underMaintenance).length).toBeGreaterThan(0);
  expect(screen.queryByText("Minor")).toBeNull();
  expect(screen.queryByText("Monitoring")).toBeNull();
});

it("merges each run of quiet past days into one row and keeps days with incidents apart", () => {
  const day = (n: number, incidents: string[] = [], isToday = false) => ({ date: new Date(Date.UTC(2026, 11, 12 - n)), key: `d${n}`, isToday, incidents });
  const rows = collapseQuietDays([day(0, [], true), day(1), day(2), day(3, ["x"]), day(4), day(5)]);
  expect(rows.map((r) => (r.quiet ? `quiet:${r.days.length}` : `day:${r.key}`))).toEqual(["day:d0", "quiet:2", "day:d3", "quiet:2"]);
});

it("leaves out Past Incidents on a page created today whose only incident is still open", () => {
  render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date() }} components={[component]} incidents={[incident({})]} idOrSubdomain="page" />);
  expect(screen.queryByText(t.pastIncidents)).not.toBeInTheDocument();
});

it("shows maintenance in the banner while a window runs, even when its components have no recent data", () => {
  const running = incident({ name: "DB upgrade", status: "monitoring", impact: "none", scheduledFor: daysAgo(0.01), scheduledUntil: new Date(Date.now() + 3600_000) });
  render(<PublicStatusPage statusPage={page} components={[{ ...component, noRecentData: true }, { ...component, id: "web", name: "Web" }]} incidents={[running]} idOrSubdomain="page" />);
  expect(screen.queryByText(t.allSystemsOperational)).not.toBeInTheDocument();
  expect(screen.getAllByText(t.underMaintenance).length).toBeGreaterThan(0);
});

it("keeps the Powered by footer when there is no history yet", () => {
  render(<PublicStatusPage statusPage={{ ...page, createdAt: new Date() }} components={[component]} incidents={[incident({})]} idOrSubdomain="page" />);
  expect(screen.queryByText(t.pastIncidents)).not.toBeInTheDocument();
  expect(screen.getByText(t.poweredBy, { exact: false })).toBeInTheDocument();
});

it("wraps a long unbroken page name instead of overflowing a phone-width view", () => {
  render(<PublicStatusPage statusPage={{ ...page, name: "A".repeat(200) }} components={[component]} incidents={[]} idOrSubdomain="page" />);
  expect(screen.getByRole("heading", { level: 1 })).toHaveClass("break-words");
});
