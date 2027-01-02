import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { CommandCenter as Data, Uptime } from "@/lib/command-center/types";
import type { TopLine } from "@/lib/command-center/top-line";
import { AVATAR_PRESETS, defaultAvatarFor } from "@/lib/avatar-presets";
import type { FirstSteps } from "@/lib/first-run/types";
import { CommandCenter } from "./command-center";
import { rowsFor } from "./paged-list";

let role = "org_owner";
const switchProject = jest.fn();
const project = { id: "p1", name: "Storefront" };
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ projectId: "p1", currentProject: { ...project, userRole: role }, switchProject }),
  useOpenedProjectId: () => "p1",
}));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { id: "me" } } }) }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));
const acknowledge = jest.fn();
jest.mock("@/actions/sre-incident-lifecycle", () => ({ acknowledgeSreIncident: (...args: unknown[]) => acknowledge(...args) }));
jest.mock("@/components/sre/incidents/new-incident-action", () => ({ NewIncidentAction: ({ defaults }: { defaults: { monitorId: string } }) => <button>Declare incident for {defaults.monitorId}</button> }));
const startJobRun = jest.fn();
jest.mock("@/components/jobs/job-context", () => ({ useJobContext: () => ({ startJobRun, isJobRunning: () => false }) }));
let steps: FirstSteps | null | undefined;
jest.mock("@/components/first-run/first-steps-panel", () => ({
  useVisibleFirstSteps: () => steps,
  FirstStepsPanel: () => <div data-testid="first-steps-panel" />,
}));
jest.mock("@/components/first-run/next-steps", () => ({ NextSteps: () => <div data-testid="next-steps" /> }));
const toastError = jest.fn();
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args), success: jest.fn() } }));

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const clear: TopLine = { key: "clear", kind: "clear", tone: "success", state: ["All clear"], title: ["Everything we watch is working"], text: ["No open incidents."], actions: [] };
const incidentLine: TopLine = {
  key: "incident:i1:open", kind: "incident", tone: "failure", state: ["SEV1, open for ", { at: ago(4), as: "for" }], title: ["Checkout is failing"], text: ["You were paged. Nobody has acknowledged it yet."], cause: "A bad deploy.",
  pager: [{ id: "me", name: "Me", note: ["Paged ", { at: ago(4), as: "ago" }] }, { id: null, name: "Sam Ortiz", note: ["Next, ", { at: ago(-1), as: "in" }] }],
  actions: [{ type: "acknowledge", incidentId: "i1", number: 1, runId: "r1", openingAt: "2026-01-01T10:00:00.000Z" }, { type: "open_incident", incidentId: "i1" }],
};
const monitor = { id: "m1", name: "Website", type: "website", state: "up" as const, lastCheckAt: ago(1) };
const answer = (over: Partial<Data> = {}): Data => ({
  at: new Date().toISOString(), userId: "me", project, line: clear, broken: false, elsewhere: { data: [] },
  alsoOpen: { incidents: [], monitors: [], jobs: [], more: false, moreJobs: false, moreMonitors: false, jobsFailed: false, incidentsKnown: true },
  monitors: { data: { counts: { up: 5, down: 0, planned: 0, paused: 0, pending: 0 }, lastCheckAt: ago(1), stopped: false, list: [monitor] } },
  services: { data: { total: 0, list: [] } },
  onCall: { data: { kind: "turns", turns: [{ scheduleId: "s1", schedule: "Primary", now: { id: "me", name: "Me" }, until: null, next: null }], direct: [] } },
  statusPages: { data: [] }, fixed: { data: [] }, ...over,
});

let current: Data | null;
let uptime: Uptime | null | "failed";
const respond = async (url: string, _init?: RequestInit): Promise<unknown> => {
  if (url.endsWith("/uptime")) return uptime === "failed" ? { ok: false, status: 500 } : { ok: true, json: async () => uptime };
  return current ? { ok: true, json: async () => current } : { ok: false, status: 500 };
};
const fetchMock = jest.fn(respond);

let client: QueryClient;
async function show(seeded: Data | null = current) {
  client = new QueryClient();
  await act(async () => {
    render(<CommandCenter seed={Promise.resolve(seeded && { userId: "me", data: seeded })} />, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  });
}
const card = (id: string) => screen.queryByTestId(id);
const line = () => screen.getByTestId("top-line");
const announced = () => document.querySelector("p[role=status].sr-only")!.textContent;

beforeEach(() => {
  jest.clearAllMocks();
  fetchMock.mockReset().mockImplementation(respond);
  global.fetch = fetchMock as unknown as typeof fetch;
  AbortSignal.timeout ??= () => new AbortController().signal;
  role = "org_owner";
  steps = null;
  current = answer();
  uptime = { percent: 99.996, days: [{ date: "2026-12-01", percent: null }, { date: "2026-12-02", percent: 97.5 }, { date: "2026-12-03", percent: 100 }] };
});
afterEach(() => {
  client.clear();
  jest.useRealTimers();
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
});

it("says that all is well, with who is on call, what is watched and the uptime of 30 days", async () => {
  await show();
  expect(screen.getByRole("heading", { level: 1, name: "Command Center" })).toBeInTheDocument();
  expect(screen.getByText("What needs you in Storefront right now")).toBeInTheDocument();
  expect(line()).toHaveTextContent("All clearEverything we watch is workingNo open incidents.");
  expect(card("on-call")).toHaveTextContent("YouNo other turn is planned");
  expect(card("what-we-watch")).toHaveTextContent("5 monitors up");
  // Floored: 99.996 is not 100.
  expect(await screen.findByText("99.99% up")).toBeInTheDocument();
  expect(screen.getByRole("img", { name: /^One bar for each of the last 30 days\. Lowest: 97\.50% on/ })).toBeInTheDocument();
  for (const id of ["also-open", "status-page", "recently-fixed"]) expect(card(id)).toBeNull();
  expect(screen.getByRole("button", { name: /Explore more/ })).toHaveAttribute("aria-expanded", "false");
});

it("shows a placeholder until the first answer, then the answer of the browser's own request", async () => {
  await show(null);
  expect(await screen.findByTestId("top-line")).toHaveTextContent("All clear");
});

it("says that the page could not be loaded, offers to try again, and recovers", async () => {
  current = null;
  await show(null);
  expect(await screen.findByText("This page could not be loaded")).toBeInTheDocument();
  let reply!: (value: unknown) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  // It stays while it is tried again, and does not go back to a placeholder.
  await waitFor(() => expect(reply).toBeDefined());
  expect(screen.getByText("This page could not be loaded")).toBeInTheDocument();
  current = answer();
  await act(async () => reply({ ok: true, json: async () => current }));
  expect(await screen.findByText("Everything we watch is working")).toBeInTheDocument();
});

describe("an incident", () => {
  it("shows the own picture of who was paged and who is next", async () => {
    // jsdom never loads images; this makes the avatar treat them as loaded.
    jest.spyOn(window.HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    jest.spyOn(window.HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1);
    current = answer({ broken: true, line: incidentLine, pagerPictures: [{ userId: "me", image: AVATAR_PRESETS[3]! }, { userId: "sam", image: null }] });
    await show();
    const pictures = [...screen.getByRole("list", { name: "Who has it" }).querySelectorAll("img")].map((img) => img.getAttribute("src"));
    // Without a picture, the same default as the member list: by id, not by name.
    expect(pictures).toEqual([AVATAR_PRESETS[3], defaultAvatarFor("sam")]);
    jest.restoreAllMocks();
  });

  beforeEach(() => { current = answer({ line: incidentLine, broken: true }); });

  it("shows how long, who was paged, who is next and the likely cause", async () => {
    await show();
    expect(line()).toHaveTextContent("SEV1, open for 4 minutes");
    expect(line()).toHaveTextContent("Likely cause, from AI: A bad deploy.");
    const people = within(screen.getByRole("list", { name: "Who has it" })).getAllByRole("listitem");
    expect(people[0]).toHaveTextContent("YouPaged 4 minutes ago");
    expect(people[1]).toHaveTextContent("Sam OrtizNext, in 1 minute");
    expect(screen.getByRole("link", { name: "Open incident" })).toHaveAttribute("href", "/incidents/i1");
  });

  it("is acknowledged from here; the news is then read out once and the title takes the focus", async () => {
    acknowledge.mockResolvedValue({ success: true, message: "Acknowledged" });
    await show();
    expect(announced()).toBe("");
    current = answer({ broken: true, line: { ...incidentLine, key: "incident:i1:acknowledged", text: ["You are handling it. Nobody else is paged."], pager: [], actions: [incidentLine.actions[1]!] } });
    fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
    await waitFor(() => expect(line()).toHaveTextContent("You are handling it."));
    expect(acknowledge).toHaveBeenCalledWith({ incidentId: "i1", runId: "r1", opening: "2026-01-01T10:00:00.000Z" });
    expect(announced()).toBe("SEV1, open for 4 minutes. Checkout is failing. You are handling it. Nobody else is paged.");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Checkout is failing" })).toHaveFocus());
  });

  it("folds the setup steps to one line", async () => {
    steps = { visible: true, canStart: false, monitor: null, alert: { done: true, channelId: null, address: null }, onCall: { done: false, canSetUp: true } };
    await show();
    expect(screen.getByTestId("folded-steps")).toHaveTextContent("Next steps 1 of 2 done. They come back when this is fixed.");
    expect(screen.queryByTestId("next-steps")).toBeNull();
    expect(card("what-we-watch")).toBeInTheDocument();
  });
});

it("refreshes every 30 seconds without reading the same news again, and says how old it is", async () => {
  jest.useFakeTimers();
  current = answer({ line: incidentLine });
  await show();
  const calls = () => fetchMock.mock.calls.filter(([url]) => url === "/api/command-center").length;
  const before = calls();
  await act(async () => { await jest.advanceTimersByTimeAsync(12_000); });
  expect(screen.getByText("Updated 12 seconds ago")).toBeInTheDocument();
  await act(async () => { await jest.advanceTimersByTimeAsync(20_000); });
  expect(calls()).toBe(before + 1);
  expect(announced()).toBe("");
});

describe("an answer the server read with the page", () => {
  const minutesOld = (minutes: number) => answer({ at: ago(minutes) });
  it("is not called live when it is an old one, and is read again at once", async () => {
    let reply!: (value: unknown) => void;
    fetchMock.mockImplementation((url) => (url.endsWith("/uptime") ? respond(url) : new Promise((resolve) => { reply = resolve; })));
    await show(minutesOld(10));
    expect(line()).toHaveTextContent("Updating");
    expect(screen.queryByText(/^Updated/)).toBeNull();
    await act(async () => reply({ ok: true, json: async () => answer() }));
    await waitFor(() => expect(line()).toHaveTextContent("All clear"));
  });
  it("replaces an older one from an earlier visit", async () => {
    client = new QueryClient();
    client.setQueryData(["dashboard", "command-center", "p1"], minutesOld(10), { updatedAt: Date.now() - 600_000 });
    fetchMock.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      render(<CommandCenter seed={Promise.resolve({ userId: "me", data: answer() })} />, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    });
    expect(line()).toHaveTextContent("All clear");
  });
});

it("does not say that no incident is open when incidents were not read", async () => {
  current = answer({ alsoOpen: { incidents: [], monitors: [{ id: "m9", name: "Nightly backup", since: ago(300) }], jobs: [], more: false, moreJobs: false, moreMonitors: false, jobsFailed: false, incidentsKnown: false } });
  await show();
  expect(card("also-open")).toHaveTextContent("Nightly backup is downFor 5 hours");
  expect(card("also-open")).not.toHaveTextContent("No incident");
});

describe("no answer", () => {
  it("is not live after two minutes, with nothing green, and comes back", async () => {
    jest.useFakeTimers();
    await show();
    current = null;
    await act(async () => { await jest.advanceTimersByTimeAsync(90_000); });
    expect(line()).toHaveAttribute("data-kind", "clear");
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(line()).toHaveTextContent("Not liveThis page stopped updating 2 minutes ago");
    expect(screen.queryByText(/^Updated/)).toBeNull();
    expect(screen.getByText(/^Last updated/)).toBeInTheDocument();
    expect(card("what-we-watch")!.closest(".grayscale")).not.toBeNull();
    expect(announced()).toMatch(/^Not live\./);
    current = answer();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); await jest.advanceTimersByTimeAsync(15_000); });
    expect(line()).toHaveTextContent("All clear");
    expect(announced()).toMatch(/^All clear\./);
  });

  it("keeps the incident it takes the place of, with a link and no button that answers old news", async () => {
    jest.useFakeTimers();
    current = answer({ line: incidentLine, broken: true });
    await show();
    current = null;
    await act(async () => { await jest.advanceTimersByTimeAsync(150_000); });
    expect(line()).toHaveTextContent("Last known: Checkout is failing.");
    expect(screen.getByRole("link", { name: "Open incident" })).toHaveAttribute("href", "/incidents/i1");
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
  });

  it("is also not live when the browser is offline", async () => {
    jest.useFakeTimers();
    await show();
    act(() => onlineManager.setOnline(false));
    await act(async () => { await jest.advanceTimersByTimeAsync(150_000); });
    expect(line()).toHaveTextContent("Not live");
  });

  it("is only updating, not green and not announced, on a tab that was away", async () => {
    jest.useFakeTimers();
    await show();
    act(() => focusManager.setFocused(false));
    await act(async () => { await jest.advanceTimersByTimeAsync(300_000); });
    expect(line()).toHaveTextContent("UpdatingGetting the latest");
    expect(announced()).toBe("");
    await act(async () => { focusManager.setFocused(true); await jest.advanceTimersByTimeAsync(11_000); });
    expect(line()).toHaveTextContent("All clear");
    expect(announced()).toBe("");
  });
});

it("keeps the page when parts fail, and names each one", async () => {
  uptime = "failed";
  current = answer({ onCall: "failed", statusPages: "failed", fixed: "failed", services: "failed", alsoOpen: { incidents: [], monitors: [], jobs: [], more: false, moreJobs: false, moreMonitors: false, jobsFailed: true, incidentsKnown: true } });
  await show();
  expect(line()).toHaveTextContent("All clear");
  expect(card("on-call")).toHaveTextContent("On-call could not be loadedSomeone may be waiting for you.");
  expect(card("status-page")).toHaveTextContent("Status pages could not be loaded");
  expect(card("recently-fixed")).toHaveTextContent("Fixed incidents could not be loaded");
  expect(card("what-we-watch")).toHaveTextContent("Services could not be loaded");
  expect(card("also-open")).toHaveTextContent("Failed jobs could not be loaded");
  const calls = fetchMock.mock.calls.length;
  fireEvent.click(within(card("on-call")!).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(calls));
});

it("keeps what is watched when only the uptime fails", async () => {
  uptime = "failed";
  jest.useFakeTimers();
  await show();
  await act(async () => { await jest.advanceTimersByTimeAsync(20_000); });
  expect(card("what-we-watch")).toHaveTextContent("The uptime of the last 30 days could not be loaded.Try againWebsite");
  const calls = fetchMock.mock.calls.length;
  fireEvent.click(within(card("what-we-watch")!).getByRole("button", { name: "Try again" }));
  await act(async () => { await jest.advanceTimersByTimeAsync(0); });
  expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
});

it("leaves out every part this person may not see", async () => {
  current = answer({ monitors: null, services: null, onCall: null, statusPages: null, fixed: null });
  await show();
  for (const id of ["also-open", "what-we-watch", "status-page", "on-call", "recently-fixed"]) expect(card(id)).toBeNull();
});

it("lists what else is open, by incident, monitor and job", async () => {
  current = answer({
    alsoOpen: {
      incidents: [{ id: "i2", number: 2, title: "Search is slow", severity: "sev3", displayStatus: "investigating", serviceName: null, openedAt: ago(60), openingAt: ago(60), acknowledgedAt: ago(50), assignee: { id: "sam", name: "Sam Ortiz" } }],
      monitors: [{ id: "m9", name: "Nightly backup", since: ago(300) }], jobs: [{ jobId: "j1", jobName: "Sign-in tests", runId: "r1", at: ago(22) }], more: false, moreJobs: false, moreMonitors: false, jobsFailed: false, incidentsKnown: true,
    },
  });
  await show();
  const rows = within(card("also-open")!).getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    "Search is slowSEV3. Sam Ortiz has it, open for 1 hourInvestigating", "Nightly backup is downFor 5 hours. No incident is open for itDown", "Sign-in tests failedLast run, 22 minutes agoOpen run of Sign-in tests",
  ]);
});

it("says who acknowledged, and calls nobody the holder before that", async () => {
  const one = (id: string, over: object) => ({ id, number: 2, title: id, severity: "sev3" as const, displayStatus: "investigating" as const, serviceName: null, openedAt: ago(60), openingAt: ago(60), acknowledgedAt: null, assignee: { id: "sam", name: "Sam Ortiz" }, ...over });
  current = answer({ alsoOpen: { incidents: [one("a", {}), one("b", { acknowledgedAt: ago(50), acknowledgedBy: { id: "priya", name: "Priya" } })], monitors: [], jobs: [], more: false, moreJobs: false, moreMonitors: false, jobsFailed: false, incidentsKnown: true } });
  await show();
  const rows = within(card("also-open")!).getAllByRole("listitem").map((row) => row.textContent);
  expect(rows[0]).toContain("Assigned to Sam Ortiz, open for");
  expect(rows[1]).toContain("Priya acknowledged it, assigned to Sam Ortiz, open for");
});

it("puts a long list of open problems in pages, worst first", async () => {
  const open = (n: number) => ({ id: `i${n}`, number: n, title: `Problem ${n}`, severity: "sev2" as const, displayStatus: "triggered" as const, serviceName: null, openedAt: ago(9), openingAt: ago(9), acknowledgedAt: null, assignee: null });
  const jobs = ["Nightly", "Weekly"].map((jobName) => ({ jobId: jobName, jobName, runId: "r1", at: ago(3) }));
  const alsoOpen = { ...answer().alsoOpen, more: true, moreJobs: true, moreMonitors: true, jobsFailed: true, incidents: [2, 3, 4, 5].map(open), monitors: [{ id: "m9", name: "Search", since: ago(2) }], jobs };
  current = answer({ broken: true, line: incidentLine, alsoOpen });
  await show();
  const rows = () => within(card("also-open")!).getAllByRole("listitem").map((row) => row.textContent).filter((text) => !text!.startsWith("Failed jobs could not be loaded"));
  expect(rows()).toHaveLength(5);
  expect(rows()[4]).toContain("Search is down");
  expect(screen.getByRole("link", { name: "All open incidents" })).toHaveAttribute("href", "/incidents");
  expect(screen.getByRole("link", { name: "All jobs" })).toHaveAttribute("href", "/jobs");
  const pager = screen.getByRole("navigation", { name: "Pages of what is also open" });
  expect(pager).toHaveTextContent("Page 1 of 2");
  expect(within(pager).getByRole("button", { name: "Go to previous page" })).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(within(pager).getByRole("button", { name: "Go to next page" }));
  expect(screen.getByRole("link", { name: "All monitors" })).toHaveAttribute("href", "/monitors");
  // What did not load is said on every page.
  expect(card("also-open")).toHaveTextContent("Failed jobs could not be loaded");
  expect(rows()).toEqual([expect.stringContaining("Nightly failed"), expect.stringContaining("Weekly failed")]);
  expect(within(pager).getByRole("button", { name: "Go to next page" })).toHaveAttribute("aria-disabled", "true");

  // The list got shorter while its last page was open: no empty page.
  current = answer({ broken: true, line: incidentLine, alsoOpen: { ...alsoOpen, jobs: [] } });
  await act(() => client.invalidateQueries());
  await waitFor(() => expect(rows()).toHaveLength(5));
  expect(screen.queryByRole("navigation", { name: "Pages of what is also open" })).toBeNull();
});

it("keeps what was fixed one tab away while something is open", async () => {
  current = answer({
    broken: true, line: incidentLine, fixed: { data: [{ id: "f1", title: "Search was down", openedAt: ago(74), resolvedAt: ago(60) }] },
    alsoOpen: { ...answer().alsoOpen, monitors: [{ id: "m9", name: "Search", since: ago(2) }] },
  });
  await show();
  expect(screen.getByRole("tab", { name: "Also open 1" })).toHaveAttribute("aria-selected", "true");
  expect(card("also-open")).not.toHaveTextContent("after 14 minutes");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Recently fixed 1" }), { button: 0 });
  expect(card("recently-fixed")).toHaveTextContent(/Search was down.*after 14 minutes/);
  // Tips on what else there is wait until it works again.
  expect(card("explore-more")).toBeNull();
});

it("puts what is watched beside what is open, else in the wide column, with a link to all", async () => {
  const list = [1, 2, 3, 4, 5, 6].map((n) => ({ ...monitor, id: `m${n}`, name: `Site ${n}` }));
  const monitors = { data: { counts: { up: 6, down: 0, planned: 0, paused: 0, pending: 0 }, lastCheckAt: ago(1), stopped: false, list } };
  const columns = () => Array.from(document.querySelectorAll("[data-fit-column]"), (column) => Array.from(column.querySelectorAll("section"), (section) => section.dataset.testid));
  current = answer({ monitors });
  await show();
  expect(within(card("what-we-watch")!).getAllByRole("listitem")).toHaveLength(5);
  expect(screen.getByRole("link", { name: "All 6 monitors" })).toHaveAttribute("href", "/monitors");
  expect(columns()).toEqual([["what-we-watch"], ["on-call"]]);
  // Without a bounded column, a long service name pushed the cards out of the page.
  for (const column of document.querySelectorAll("[data-fit-column]")) expect(column).toHaveClass("min-w-0", "grid-cols-1");

  current = answer({ monitors, broken: true, line: incidentLine, alsoOpen: { ...answer().alsoOpen, monitors: [{ id: "m9", name: "Search", since: ago(2) }] } });
  await act(() => client.invalidateQueries());
  await waitFor(() => expect(columns()).toEqual([["also-open"], ["on-call", "what-we-watch"]]));
});

it.each([
  ["all fit, so no pager", 300, 61, 4, 4], ["the pager needs room too", 300, 61, 5, 4], ["a low window still shows two", 40, 61, 9, 2], ["a tall one stops at 15", 5000, 61, 50, 15], ["not laid out yet", 0, 0, 9, 5],
])("rows for the window: %s", (_, room, row, count, rows) => expect(rowsFor(room, row, count)).toBe(rows));

it("shows services instead of monitors, and that nothing was checked", async () => {
  current = answer({
    monitors: { data: { counts: { up: 3, down: 2, planned: 1, paused: 0, pending: 0 }, lastCheckAt: ago(18), stopped: true, list: [monitor] } },
    services: { data: { total: 12, list: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `sv${n}`, name: `Checkout ${n}`, monitors: 2, state: "unchecked" as const })) } },
  });
  await show();
  expect(card("what-we-watch")).toHaveTextContent(/Last check .*Checkout 12 monitorsNot checked.*All 12 services/);
  expect(card("what-we-watch")).not.toHaveTextContent("Website");
});

it("counts what is not up", async () => {
  current = answer({ monitors: { data: { counts: { up: 3, down: 2, planned: 1, paused: 1, pending: 1 }, lastCheckAt: ago(1), stopped: false, list: [1, 2, 3, 4, 5, 6].map((n) => ({ ...monitor, id: `m${n}`, state: "down" as const })) } } });
  await show();
  expect(card("what-we-watch")).toHaveTextContent("3 up, 2 down, 1 planned, 1 waiting, 1 paused");
  expect(screen.getByRole("link", { name: "All 8 monitors" })).toHaveAttribute("href", "/monitors");
});

describe("on call", () => {
  it.each<[string, Data["onCall"], string]>([
    ["nobody, until the next turn", { data: { kind: "turns", turns: [{ scheduleId: "s1", schedule: "Primary", now: null, until: ago(-30), next: { id: "sam", name: "Sam Ortiz" } }], direct: [] } }, "Nobody[Uu]ntil .*, then Sam Ortiz"],
    ["several schedules by name", { data: { kind: "turns", turns: ["Primary", "Backup"].map((schedule) => ({ scheduleId: schedule, schedule, now: { id: "sam", name: "Sam Ortiz" }, until: ago(-30), next: { id: "me", name: "Me" } })), direct: [] } }, "Sam OrtizPrimary. Until .*, then youSam OrtizBackup. Until"],
    ["an empty schedule and a person without one", { data: { kind: "turns", turns: [{ scheduleId: "s1", schedule: "Primary", now: null, until: null, next: null }], direct: ["Sam Ortiz"] } }, "NobodyNo turn is plannedSam OrtizPaged without a schedule"],
    ["nothing set up", { data: { kind: "none", canSetUp: true } }, "^On call nowThis project pages nobody yetIncidents send alerts, but wake nobody.Set up on-call"],
    ["people without a schedule", { data: { kind: "direct", names: ["Sam Ortiz"] } }, "Sam OrtizPaged without a schedule"],
    ["channels only", { data: { kind: "direct", names: [] } }, "No person is paged"],
    ["on-call off", { data: { kind: "off", channels: ["Email address", "Slack channel"] } }, "Alerts go toEmail addressSlack channel"],
    ["on-call off without a channel", { data: { kind: "off", channels: [] } }, "No channel is set up"],
  ])("%s", async (_name, onCall, text) => {
    current = answer({ onCall });
    await show();
    expect(card("on-call")!.textContent).toMatch(new RegExp(text));
  });
  it("offers no setup to someone who cannot do it", async () => {
    current = answer({ onCall: { data: { kind: "none", canSetUp: false } } });
    await show();
    expect(screen.queryByRole("link", { name: "Set up on-call" })).toBeNull();
  });
});

it("reminds of the status page, and gives a viewer only a way to open it", async () => {
  current = answer({ statusPages: { data: [{ id: "sp1", name: "Acme status", problem: "no_update", canPost: true }, { id: "sp2", name: "Docs status", problem: "still_open", canPost: true }, { id: "sp3", name: "Third", problem: "no_update", canPost: false }] } });
  await show();
  expect(screen.getByRole("link", { name: "Post an update on Acme status" })).toHaveAttribute("href", "/status-pages/sp1?tab=incidents");
  expect(screen.getByRole("link", { name: "Close it on Docs status" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open on Third" })).toBeInTheDocument();
});

it("lists what was fixed and how long it took", async () => {
  current = answer({ fixed: { data: [{ id: "i8", title: "Search was down", openedAt: ago(60), resolvedAt: ago(46) }] } });
  await show();
  expect(card("recently-fixed")).toHaveTextContent(/Search was down.*after 14 minutes/);
});

it("puts an incident of another project first, and opens it there", async () => {
  switchProject.mockResolvedValue(false);
  current = answer({ elsewhere: { data: [{ id: "i7", title: "Stock sync is failing", sent: true, project: { id: "p2", name: "Warehouse" } }, { id: "i9", title: "Second", sent: false, project: { id: "p3", name: "Shop" } }] } });
  await show();
  const list = screen.getByRole("list", { name: "Waiting for you in other projects" });
  expect(list).toHaveTextContent("You were paged in WarehouseStock sync is failing. Nobody has acknowledged it yet.");
  expect(list).toHaveTextContent("You are being paged in Shop");
  expect(list.compareDocumentPosition(line()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open Stock sync is failing" }));
  expect(switchProject).toHaveBeenCalledWith("p2", "/incidents/i7");
  await waitFor(() => expect(screen.getByRole("button", { name: "Open Stock sync is failing" })).toBeEnabled());
});

describe("a new project", () => {
  const one = { data: { counts: { up: 1, down: 0, planned: 0, paused: 0, pending: 0 }, lastCheckAt: ago(1), stopped: false, list: [monitor] } };
  const first: FirstSteps = { visible: true, canStart: true, monitor: { id: "m1", name: "Site", target: "https://www.example.com/", status: "up", responseTimeMs: 1, nextCheckAt: null, recent: [] }, alert: { done: false, channelId: null, address: null }, team: { done: false, used: 1, limit: null }, onCall: { done: false, canSetUp: true }, statusPage: { done: false } };

  it("shows only its first steps", async () => {
    steps = first;
    current = answer({ monitors: one });
    await show();
    expect(line()).toHaveTextContent("example.com is upFour steps make this useful for your whole team.");
    expect(screen.getByTestId("first-steps-panel")).toBeInTheDocument();
    expect(card("on-call")).toBeNull();
  });
  it("waits for them, so that the other cards do not show first", async () => {
    steps = undefined;
    current = answer({ monitors: one });
    await show();
    expect(screen.queryByTestId("top-line")).toBeNull();
  });
  it.each<[string, Partial<Data>, string]>([
    ["the monitors could not be read", { monitors: "failed", line: { ...clear, key: "unknown", kind: "unknown", tone: "warning" } }, "what-we-watch"],
    ["jobs failed", { monitors: one, alsoOpen: { incidents: [], monitors: [], jobs: ["a", "b"].map((id) => ({ jobId: id, jobName: id, runId: id, at: ago(1) })), more: false, moreJobs: false, moreMonitors: false, jobsFailed: false, incidentsKnown: true } }, "also-open"],
    ["a status page still shows a problem", { monitors: one, statusPages: { data: [{ id: "sp1", name: "Acme status", problem: "still_open", canPost: true }] } }, "status-page"],
    ["who is on call could not be read", { monitors: one, onCall: "failed" }, "on-call"],
  ])("never hides behind its steps that %s", async (_name, over, id) => {
    steps = first;
    current = answer(over);
    await show();
    expect(card(id)).toBeInTheDocument();
  });
  it("does not wait for them while something is broken", async () => {
    steps = undefined;
    current = answer({ monitors: one, line: incidentLine, broken: true });
    await show();
    expect(line()).toHaveTextContent("Checkout is failing");
  });
  it("does not read the same good news twice when they arrive", async () => {
    steps = undefined;
    await show();
    steps = first;
    current = answer({ at: new Date(Date.now() + 1_000).toISOString() });
    await act(async () => { await client.refetchQueries(); });
    await waitFor(() => expect(line()).toHaveTextContent("example.com is up"));
    expect(announced()).toBe("");
  });
  it("shows them above the cards when more is watched", async () => {
    steps = first;
    await show();
    expect(screen.getByTestId("next-steps")).toBeInTheDocument();
    expect(card("on-call")).toBeInTheDocument();
  });
  it("says that all is set up once they are done, and keeps Explore more", async () => {
    steps = { ...first, alert: { ...first.alert!, done: true }, team: { ...first.team!, done: true }, onCall: { done: true, canSetUp: true }, statusPage: { done: true } };
    current = answer({ monitors: one });
    await show();
    expect(line()).toHaveTextContent("Alerts, team, on-call and status page are set up.");
    fireEvent.click(screen.getByRole("button", { name: /Explore more/ }));
    expect(within(screen.getByTestId("explore-more")).getAllByRole("link")).toHaveLength(7);
  });
  it("starts with the first form while that is still open, else with the full one", async () => {
    const nothing: TopLine = { ...clear, key: "nothing_watched", kind: "nothing_watched", tone: "neutral", actions: [{ type: "add_website" }, { type: "add_other" }] };
    const none = { data: { ...one.data, counts: { ...one.data.counts, up: 0 }, list: [] } };
    steps = { ...first, monitor: null };
    current = answer({ line: nothing, monitors: none });
    await show();
    expect(screen.getByRole("link", { name: "Add a website" })).toHaveAttribute("href", "/setup");
    expect(screen.getByRole("link", { name: "Something else" })).toHaveAttribute("href", "/monitors/create");
  });
  it("offers a viewer nothing to create", async () => {
    role = "project_viewer";
    await show();
    fireEvent.click(screen.getByRole("button", { name: /Explore more/ }));
    expect(screen.queryByRole("link", { name: /Heartbeats/ })).toBeNull();
  });
});

describe("a failed job", () => {
  const post = () => fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
  beforeEach(() => { current = answer({ line: { ...clear, key: "job", kind: "job_failed", tone: "warning", actions: [{ type: "open_run", runId: "r1" }, { type: "run_again", jobId: "j1", jobName: "Sign-in tests" }] } }); });

  it("runs again with its own tests", async () => {
    await show();
    fetchMock.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ tests: [{ id: "t1", name: "Sign in" }] }) })).mockImplementationOnce(async () => ({ ok: true, json: async () => ({ runId: "r2" }) }));
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    await waitFor(() => expect(startJobRun).toHaveBeenCalledWith("r2", "j1", "Sign-in tests"));
    expect(JSON.parse(String(post()![1]!.body))).toEqual({ jobId: "j1", tests: [{ id: "t1", name: "Sign in", title: "Sign in" }], trigger: "manual" });
  });
  it.each<[string, unknown[], string]>([
    ["the job cannot be read", [{ ok: false }], "The job could not be read. Try again."],
    ["it has no tests", [{ ok: true, json: async () => ({ tests: [] }) }], "This job has no tests."],
    ["the run is refused", [{ ok: true, json: async () => ({ tests: [{ id: "t1" }] }) }, { ok: false, status: 429, text: async () => '{"error":"Too many runs"}' }], "Too many runs"],
    ["the plan is used up", [{ ok: true, json: async () => ({ tests: [{ id: "t1" }] }) }, { ok: false, status: 402, text: async () => '{"error":"BILLING_BLOCKED: No minutes left"}' }], "No minutes left"],
  ])("says so when %s", async (_name, answers, description) => {
    await show();
    for (const next of answers) fetchMock.mockImplementationOnce(async () => next);
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("The job did not start", { description }));
    expect(startJobRun).not.toHaveBeenCalled();
  });
});

it("links every other action to its place", async () => {
  const actions: TopLine["actions"] = [
    { type: "declare", monitorId: "m1" }, { type: "open_monitor", monitorId: "m1" }, { type: "open_monitors" }, { type: "open_maintenance" },
    { type: "add_cover", scheduleId: "s1" }, { type: "open_schedule", scheduleId: "s1" }, { type: "system_status" },
    { type: "open_service", serviceId: "v1" }, { type: "open_services" }, { type: "open_status_page", statusPageId: "sp1" }, { type: "open_status_pages" },
  ];
  current = answer({ line: { ...clear, actions } });
  await show();
  expect(within(line()).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    ["Open the monitor", "/monitors/m1"], ["Open monitors", "/monitors"], ["Open maintenance", "/monitors?tab=maintenance"], ["Add cover", "/on-call/schedules/s1"], ["Open the schedule", "/on-call/schedules/s1"],
    ["See Supercheck system status (opens in a new tab)", "https://status.supercheck.io"],
    ["Open the service", "/services/v1"], ["Open services", "/services"], ["Open the status page", "/status-pages/sp1?tab=incidents"], ["Open status pages", "/status-pages"],
  ]);
  expect(screen.getByRole("button", { name: "Declare incident for m1" })).toBeInTheDocument();
});
