import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { MemberFirstScreen } from "@/lib/first-run/types";
import type { SetupResponse } from "@/lib/setup/types";
import { AccessPausedProvider } from "@/components/subscription-guard";
import { FirstRunPage } from "./first-run-page";
import { MemberWelcome } from "./member-welcome";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const MONITOR_ID = "33333333-3333-4333-8333-333333333333";
const CHANNEL_ID = "44444444-4444-4444-8444-444444444444";

const replace = jest.fn();
const push = jest.fn();
let search = "";
jest.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }), useSearchParams: () => new URLSearchParams(search) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: jest.fn() }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { id: "u1", email: "priya@harborgoods.example" } } }) }));
jest.mock("@/lib/analytics/track", () => ({ track: jest.fn().mockResolvedValue(true), isTracking: () => true }));

const { useAppConfig } = jest.requireMock("@/hooks/use-app-config") as { useAppConfig: jest.Mock };
const { useProjectContext } = jest.requireMock("@/hooks/use-project-context") as { useProjectContext: jest.Mock };
const { track } = jest.requireMock("@/lib/analytics/track") as { track: jest.Mock };

type Reply = { status: number; body: unknown; headers?: Record<string, string> };
let setup: SetupResponse;
let preferences: { persona: "qa" | null; seen: boolean };
/** Answers that replace the default one, by "METHOD path". */
let answers: Record<string, Reply | (() => Reply)>;
let results: Array<ReturnType<typeof result>>;
/** The monitor's stored state, where it is not simply the newest result's. */
let monitor: { status?: string; lastCheckAt?: string | null };
const ok = (body: unknown = {}): Reply => ({ status: 200, body });

const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  const path = url.replace(`/api/projects/${PROJECT_ID}`, "").replace(/\?.*/, "");
  const custom = answers[`${method} ${path}`];
  const reply = custom
    ? typeof custom === "function"
      ? custom()
      : custom
    : ((): Reply => {
        switch (`${method} ${path}`) {
          case "GET /setup":
          case "PUT /setup":
            return ok(setup);
          case "GET /api/me/preferences":
            return ok(preferences);
          case "PUT /api/me/preferences":
            return ok({ persona: null, seen: true });
          case "GET /api/notification-providers":
            return ok([]);
          case "POST /api/notification-providers":
            return { status: 201, body: { id: CHANNEL_ID } };
          case "POST /api/monitors":
            return { status: 201, body: { id: MONITOR_ID } };
          case `GET /api/monitors/${MONITOR_ID}/results`:
            return ok({ data: results.slice(0, 1) });
          case `GET /api/monitors/${MONITOR_ID}`:
            return ok({ status: !results[0] ? "pending" : results[0].isUp ? "up" : "down", lastCheckAt: results[0]?.checkedAt ?? null, recentResults: results, ...monitor });
          case `POST /api/monitors/${MONITOR_ID}/check`:
            return { status: 202, body: { requestedAt: new Date().toISOString() } };
          case `PATCH /api/monitors/${MONITOR_ID}`:
            return ok({ updatedAt: new Date().toISOString() });
          default:
            return ok();
        }
      })();
  return { ok: reply.status < 400, status: reply.status, json: async () => reply.body, headers: { get: (name: string) => reply.headers?.[name] ?? null } };
});
const calls = (method: string, path: string) =>
  fetchMock.mock.calls.filter(([url, init]) => (init?.method ?? "GET") === method && url.includes(path)).map(([, init]) => (init?.body ? JSON.parse(init.body as string) : undefined));

const project = (role = "org_owner", id = PROJECT_ID) => ({ currentProject: { id, name: "Web", userRole: role }, switchProject, refreshProjects, loading: false });
const switchProject = jest.fn();
const refreshProjects = jest.fn();

// jsdom has no layout; the select scrolls its chosen option into view.
Element.prototype.scrollIntoView = jest.fn();

let resultId = 0;
const result = (isUp: boolean, details: Record<string, unknown> = {}, responseTimeMs: number | null = 182) => {
  const startedAtMs = Date.now() + ++resultId;
  return { id: `r${resultId}`, executionGroupId: null as string | null, checkedAt: new Date(startedAtMs).toISOString(), isUp, responseTimeMs, details: { startedAtMs, ...details } };
};
const checkGives = (next: () => ReturnType<typeof result>) => (): Reply => {
  const requestedAt = new Date().toISOString();
  results = [next(), ...results];
  return { status: 202, body: { requestedAt } };
};
/** What the server does on a change: it saves, then starts a check by itself, which gives `next`. */
const changeStartsCheck = (next: () => ReturnType<typeof result>) => () => {
  const updatedAt = new Date().toISOString();
  results = [next(), ...results];
  return ok({ updatedAt });
};

beforeEach(() => {
  jest.clearAllMocks();
  window.sessionStorage.clear();
  search = "";
  answers = {};
  results = [];
  monitor = {};
  preferences = { persona: null, seen: false };
  setup = {
    projectId: PROJECT_ID,
    projectName: "Web",
    state: { status: "not_started", currentStep: null, draft: {}, skipped: [], statusPageOptOut: false, lock: null, lastAiRunAt: null, scanResult: null, completedAt: null, dismissedAt: null, updatedAt: null },
    permissions: { canEdit: true, canUpdateProject: true },
    monitorsRemaining: 10,
    minIntervalMinutes: 5,
    canCheckNow: true,
    projectEmpty: true,
  };
  switchProject.mockResolvedValue(true);
  useAppConfig.mockReturnValue({ isSelfHosted: false, isFetched: true, error: null });
  useProjectContext.mockReturnValue(project());
  global.fetch = fetchMock as unknown as typeof fetch;
});

const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const renderPage = (ui = <FirstRunPage />) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(ui, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
};
const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name }, { timeout: 4000 });
async function start(address = "harborgoods.example") {
  renderPage();
  await heading("What should we watch?");
  type(screen.getByLabelText("Website address"), address);
  fireEvent.click(screen.getByRole("button", { name: "Start checking" }));
}

describe("the form", () => {
  it("creates the alert channel and the monitor, finishes setup, and shows the real result", async () => {
    results = [result(true, { sslCertificate: { valid: true, validTo: "2027-03-14T00:00:00Z" } })];
    await start();

    // The finished check is shown with its certificate before the result.
    expect(await screen.findByText("Connected securely")).toBeInTheDocument();
    expect(await heading("Your site is up. We're watching it now.")).toHaveFocus();
    expect(screen.getByText("harborgoods.example answered in 182 ms. We check again every 5 minutes, day and night.")).toBeInTheDocument();
    expect(screen.getByTestId("how-it-works").children).toHaveLength(5);

    expect(calls("POST", "/setup/address")).toEqual([{ url: "https://harborgoods.example/" }]);
    expect(calls("POST", "/api/notification-providers")).toEqual([expect.objectContaining({ type: "email", config: expect.objectContaining({ emails: "priya@harborgoods.example" }) })]);
    const [sent] = calls("POST", "/api/monitors");
    expect(sent).toMatchObject({ onlyInEmptyProject: true, name: "harborgoods.example website", type: "website", target: "https://harborgoods.example/", frequencyMinutes: 5, config: { enableSslCheck: true } });
    expect(sent.alertConfig).toMatchObject({ enabled: true, notificationProviders: [CHANNEL_ID], alertOnFailure: true, failureThreshold: 2, incidentEnabled: true });
    expect(calls("PUT", "/api/me/preferences")).toEqual([{ persona: null, setupEmails: true }]);
    expect(calls("PUT", "/setup")).toEqual([expect.objectContaining({ status: "completed", draft: expect.objectContaining({ created: { "first-run": MONITOR_ID } }) })]);
  });

  it("counts the signup and the first result, without the address, the email or the result", async () => {
    results = [result(true)];
    await start();
    await heading("Your site is up. We're watching it now.");
    expect(track.mock.calls.filter(([event]) => event === "first_result_seen")).toEqual([["first_result_seen"]]);
    expect(track).toHaveBeenCalledWith("signup_finished", expect.objectContaining({ role: "creator" }));
    expect(JSON.stringify(track.mock.calls)).not.toMatch(/harborgoods|priya/);
  });

  it("saves the optional answer about hearing of Supercheck only when one was given, then opens the dashboard", async () => {
    results = [result(true)];
    await start();
    await heading("Your site is up. We're watching it now.");
    expect(screen.getByRole("combobox", { name: "How did you hear about us?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Go to your Command Center" }));
    expect(push).toHaveBeenCalledWith("/");
    expect(calls("PUT", "/api/me/heard-about")).toEqual([]);
  });

  it("saves that answer when one was chosen", async () => {
    results = [result(true)];
    await start();
    await heading("Your site is up. We're watching it now.");
    fireEvent.keyDown(screen.getByRole("combobox", { name: "How did you hear about us?" }), { key: "Enter" });
    const [option] = await screen.findAllByRole("option");
    fireEvent.keyDown(option, { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "Go to your Command Center" }));
    await waitFor(() => expect(calls("PUT", "/api/me/heard-about")).toEqual([{ heardAbout: expect.any(String) }]));
    expect(track).toHaveBeenCalledWith("heard_about_answered", { answer: expect.any(String) });
  });

  it("respects a cleared setup email box", async () => {
    results = [result(true)];
    renderPage();
    await heading("What should we watch?");
    fireEvent.click(screen.getByRole("checkbox", { name: "Email me setup tips during my trial" }));
    type(screen.getByLabelText("Website address"), "https://harborgoods.example");
    fireEvent.click(screen.getByRole("button", { name: "Start checking" }));
    await waitFor(() => expect(calls("PUT", "/api/me/preferences")).toEqual([{ persona: null, setupEmails: false }]));
  });

  it("asks nothing about setup emails or marketing on a self-hosted install", async () => {
    useAppConfig.mockReturnValue({ isSelfHosted: true, isFetched: true, error: null });
    results = [result(true)];
    await start();
    await heading("Your site is up. We're watching it now.");
    expect(calls("PUT", "/api/me/preferences")).toEqual([{ persona: null }]);
    expect(screen.queryByLabelText("How did you hear about us?")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("goes on when an admin who is impersonating cannot answer about setup emails", async () => {
    answers["PUT /api/me/preferences"] = { status: 403, body: { error: "impersonated" } };
    results = [result(true)];
    await start();
    await heading("Your site is up. We're watching it now.");
  });

  it.each([
    ["", "Enter the address of your website."],
    ["my website", "Enter a web address, such as example.com."],
    ["harborgoods", "Enter a web address, such as example.com."],
  ])("keeps %j on the form without asking the server", async (text, message) => {
    renderPage();
    await heading("What should we watch?");
    const field = screen.getByLabelText("Website address");
    if (text) type(field, text);
    fireEvent.click(screen.getByRole("button", { name: "Start checking" }));
    expect(field).toHaveAccessibleDescription(message);
    expect(field).toHaveFocus();
    expect(calls("POST", "/setup/address")).toEqual([]);
  });

  it("wants one email address", async () => {
    renderPage();
    await heading("What should we watch?");
    type(screen.getByLabelText("Website address"), "example.com");
    const email = screen.getByLabelText("Email for alerts");
    expect(email).toHaveValue("priya@harborgoods.example");
        type(email, "a@b.co, c@d.co");
    fireEvent.click(screen.getByRole("button", { name: "Start checking" }));
    expect(email).toHaveAccessibleDescription("Enter one email address.");
  });

  it("goes to the dashboard without a website and leaves setup open for later", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "I don't have a website to check yet" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/"));
    expect(calls("PUT", "/setup")).toEqual([expect.objectContaining({ status: "in_progress", skipped: ["app"] })]);
    expect(calls("PUT", "/api/me/preferences")).toEqual([{ persona: null, setupEmails: true }]);
    expect(calls("POST", "/api/monitors")).toEqual([]);
  });
});

describe("an address that can't be used saves nothing", () => {
  const nothingSaved = () => {
    for (const path of ["/api/notification-providers", "/api/monitors"]) expect(calls("POST", path)).toEqual([]);
    expect(calls("PUT", "")).toEqual([]);
  };

  it("shows that the address can't be found under the field, and tries again", async () => {
    answers["POST /setup/address"] = { status: 422, body: { error: "We can't find harborgoods.example. Check the spelling." } };
    await start();
    const field = screen.getByLabelText("Website address");
    await waitFor(() => expect(field).toHaveAccessibleDescription("We can't find harborgoods.example. Check the spelling."));
    expect(field).toHaveFocus();
    nothingSaved();

    delete answers["POST /setup/address"];
    results = [result(true)];
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await heading("Your site is up. We're watching it now.");
  });

  it("stops at the plan limit before anything is saved", async () => {
    setup.monitorsRemaining = 0;
    await start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Your plan has no room for another monitor");
    nothingSaved();
  });

  it("shows the server's own reason when it refuses the monitor, and uses the same alert channel on the next try", async () => {
    answers["POST /api/monitors"] = { status: 402, body: { error: "Your trial has ended" } };
    await start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Your trial has ended");
    answers["GET /api/notification-providers"] = ok([{ id: CHANNEL_ID, type: "email", name: "Renamed", isEnabled: true, config: { emails: "priya@harborgoods.example" } }]);
    delete answers["POST /api/monitors"];
    results = [result(true)];
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await heading("Your site is up. We're watching it now.");
    expect(calls("POST", "/api/notification-providers")).toHaveLength(1);
  });

  it.each([
    ["goes to someone else", { isEnabled: true, config: { emails: "sam@harborgoods.example" } }],
    ["is turned off", { isEnabled: false, config: { emails: "priya@harborgoods.example" } }],
  ])("adds a channel when the one with the expected name %s", async (_name, channel) => {
    answers["GET /api/notification-providers"] = ok([{ id: OTHER_ID, type: "email", name: "Email – priya@harborgoods.example", ...channel }]);
    results = [result(true)];
    await start();
    await heading("Your site is up. We're watching it now.");
    expect(calls("POST", "/api/monitors")[0].alertConfig.notificationProviders).toEqual([CHANNEL_ID]);
  });

  it.each([[{}], [{ data: "x" }], [null]])("does not take an unexpected channel list (%j) for an empty one", async (body) => {
    answers["GET /api/notification-providers"] = ok(body);
    await start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again.");
    expect(calls("POST", "/api/notification-providers")).toEqual([]);
    expect(calls("POST", "/api/monitors")).toEqual([]);
  });

  it("adds no channel and no monitor when the channels can't be read", async () => {
    answers["GET /api/notification-providers"] = { status: 500, body: {} };
    await start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not read the alert channels. Try again.");
    expect(calls("POST", "/api/notification-providers")).toEqual([]);
    expect(calls("POST", "/api/monitors")).toEqual([]);
  });

  it("uses the monitor of a first try whose answer was lost, instead of adding another", async () => {
    let made = false;
    answers["GET /setup"] = () => ok({ ...setup, projectEmpty: !made });
    answers["GET /api/monitors"] = ok({ data: [{ id: MONITOR_ID, type: "website", target: "https://harborgoods.example/", createdByUserId: "u1" }] });
    answers["POST /api/monitors"] = () => {
      made = true;
      return { status: 502, body: {} };
    };
    await start();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    results = [result(true)];
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await heading("Your site is up. We're watching it now.");
    expect(calls("POST", "/api/monitors").filter(Boolean)).toHaveLength(1);
  });

  const filledMeanwhile = (monitors: unknown, post: Reply = { status: 409, body: { error: "In use" } }) => {
    let made = false;
    answers["GET /setup"] = () => ok({ ...setup, projectEmpty: !made });
    answers["GET /api/monitors"] = ok({ data: monitors });
    answers["POST /api/monitors"] = () => {
      made = true;
      return post;
    };
  };

  it("leaves a teammate's monitor of the same address alone", async () => {
    filledMeanwhile([{ id: MONITOR_ID, type: "website", target: "https://harborgoods.example/", createdByUserId: "u2" }]);
    await start();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/"));
    expect(calls("PUT", "/setup")).toEqual([]);
  });

  it("does not adopt the person's own monitor that this form did not make", async () => {
    let reads = 0;
    answers["GET /setup"] = () => ok({ ...setup, projectEmpty: reads++ === 0 });
    answers["GET /api/monitors"] = ok({ data: [{ id: MONITOR_ID, type: "website", target: "https://harborgoods.example/", createdByUserId: "u1" }] });
    await start();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/"));
    nothingSaved();
  });

  it("goes to the dashboard when the server finds the project in use at the last moment", async () => {
    filledMeanwhile([]);
    await start();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/"));
  });

  it("says why when the refusal is about something else, such as a project switch in another tab", async () => {
    answers["POST /api/monitors"] = { status: 409, body: { error: "Project changed in another tab" } };
    await start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Project changed in another tab");
    expect(push).not.toHaveBeenCalled();
  });

  it("does not take a failed read of the monitors for someone else's setup", async () => {
    filledMeanwhile([], { status: 502, body: {} });
    await start();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    answers["GET /api/monitors"] = { status: 500, body: {} };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not read this project. Try again."));
    expect(push).not.toHaveBeenCalled();
  });

  it("is off while the organization has no access, except for leaving", async () => {
    renderPage(<AccessPausedProvider value="billing"><FirstRunPage /></AccessPausedProvider>);
    await heading("What should we watch?");
    expect(screen.getByRole("button", { name: "Start checking" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "I don't have a website to check yet" })).toBeEnabled();
  });

  it("goes to the dashboard when someone else filled the project meanwhile", async () => {
    let reads = 0;
    answers["GET /setup"] = () => ok({ ...setup, projectEmpty: reads++ === 0 });
    answers["GET /api/monitors"] = ok({ data: [] });
    await start();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/"));
    nothingSaved();
  });
});

describe("a first check that fails keeps the monitor", () => {
  it("503: says what it means, checks again, and goes on when the site is back", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    expect(screen.getByText(/returned error 503/)).toBeInTheDocument();
    expect(track).toHaveBeenCalledWith("first_result_seen");
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();

    answers[`POST /api/monitors/${MONITOR_ID}/check`] = checkGives(() => result(true));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await heading("Your site is up. We're watching it now.");
    expect(track.mock.calls.filter(([event]) => event === "first_result_seen")).toHaveLength(1);
  });

  it("503: Continue still shows the picture, without saying the site is up", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await heading("We're watching harborgoods.example");
    expect(screen.queryByText("Up")).toBeNull();
    expect(screen.getByTestId("how-it-works")).toBeInTheDocument();
  });

  it("503: Change address moves the same monitor, and an unknown address leaves it alone", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    fireEvent.click(screen.getByRole("button", { name: "Change address" }));
    const field = screen.getByLabelText("Website address");
    expect(field).toHaveValue("https://harborgoods.example/");

        type(field, "shop.example");
    answers["POST /setup/address"] = { status: 422, body: { error: "We can't find shop.example. Check the spelling." } };
    fireEvent.click(screen.getByRole("button", { name: "Save and check" }));
    await waitFor(() => expect(field).toHaveAccessibleDescription(/can't find shop.example/));
    expect(calls("PATCH", "/api/monitors")).toEqual([]);

    delete answers["POST /setup/address"];
    answers[`PATCH /api/monitors/${MONITOR_ID}`] = changeStartsCheck(() => result(true));
    fireEvent.click(screen.getByRole("button", { name: "Save and check" }));
    await heading("Your site is up. We're watching it now.");
    expect(calls("PATCH", `/api/monitors/${MONITOR_ID}`)).toEqual([{ name: "shop.example website", target: "https://shop.example/", config: { enableSslCheck: true }, alertConfig: { alertOnSslExpiration: true } }]);
    expect(calls("POST", "/api/monitors").filter(Boolean)).toHaveLength(1);
    // Saving started the check, so a second one is not asked for.
    expect(calls("POST", `/api/monitors/${MONITOR_ID}/check`)).toEqual([]);
  });

  it("checks again when the address was sent unchanged", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    fireEvent.click(screen.getByRole("button", { name: "Change address" }));
    answers[`POST /api/monitors/${MONITOR_ID}/check`] = checkGives(() => result(true));
    fireEvent.click(screen.getByRole("button", { name: "Save and check" }));
    await heading("Your site is up. We're watching it now.");
    expect(calls("PATCH", "/api/monitors")).toEqual([]);
  });

  it("does not show a late result of the old address as the new one's", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    fireEvent.click(screen.getByRole("button", { name: "Change address" }));
    type(screen.getByLabelText("Website address"), "shop.example");
    fireEvent.click(screen.getByRole("button", { name: "Save and check" }));
    await heading("Checking shop.example");
    await act(async () => undefined);
    // A scheduled check of the old address was still running when the new one was saved, and answers now.
    results = [result(false, { statusCode: 500, startedAtMs: Date.now() - 5_000 }), ...results];
    const reads = calls("GET", `/api/monitors/${MONITOR_ID}`).length;
    await waitFor(() => expect(calls("GET", `/api/monitors/${MONITOR_ID}`).length).toBeGreaterThan(reads), { timeout: 4000 });
    await act(async () => undefined);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Checking shop.example");
    results = [result(true), ...results];
    await heading("Your site is up. We're watching it now.");
  });

  it("waits for all locations, then shows what they decided together", async () => {
    const location = (isUp: boolean, details = {}) => ({ ...result(isUp, details), executionGroupId: "g1" });
    results = [location(false, { statusCode: 503 })];
    monitor = { status: "pending", lastCheckAt: null };
    await start();
    await heading("Checking harborgoods.example");
    await waitFor(() => expect(calls("GET", `/api/monitors/${MONITOR_ID}`).length).toBeGreaterThan(0));
    await act(async () => undefined);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Checking harborgoods.example");

    // Two of three answered: the monitor is up, though the first and the last result are not.
    results = [location(false, { statusCode: 503 }), location(true), location(true), ...results];
    monitor = { status: "up", lastCheckAt: results[0].checkedAt };
    await heading("Your site is up. We're watching it now.");
    expect(screen.getByText(/answered in 182 ms/)).toBeInTheDocument();
  });

  it("403: says a firewall probably stopped the check, and can count the answer as working", async () => {
    results = [result(false, { statusCode: 403 })];
    await start();
    await heading("Your site turned our check away");
    expect(screen.getByText(/a firewall or bot protection stopped us/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "How to allow us" })).toHaveAttribute("href", expect.stringContaining("#allow-supercheck"));

    answers[`PATCH /api/monitors/${MONITOR_ID}`] = changeStartsCheck(() => result(true));
    fireEvent.click(screen.getByRole("button", { name: "Count 403 as working" }));
    await heading("Your site is up. We're watching it now.");
    expect(calls("PATCH", `/api/monitors/${MONITOR_ID}`)).toEqual([{ config: { expectedStatusCodes: "200-299,403" } }]);
    expect(calls("POST", `/api/monitors/${MONITOR_ID}/check`)).toEqual([]);
  });

  it("no answer at all: gives the reason", async () => {
    results = [result(false, { errorMessage: "Connection timed out" }, null)];
    await start();
    await heading("We can't open your site");
    expect(screen.getByText("Reason: Connection timed out")).toBeInTheDocument();
  });

  it("offers no Check again on the Free plan", async () => {
    setup.canCheckNow = false;
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
  });

  it("keeps the last answer when the same address is sent again on the Free plan", async () => {
    setup.canCheckNow = false;
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    fireEvent.click(screen.getByRole("button", { name: "Change address" }));
    fireEvent.click(screen.getByRole("button", { name: "Save and check" }));
    await heading("Your site answered with an error");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/check"))).toHaveLength(0);
  });

  it("keeps the last answer and says why when a new check can't start", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    answers[`POST /api/monitors/${MONITOR_ID}/check`] = { status: 500, body: { error: "Queue is full" } };
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Queue is full");
    expect(screen.getByText(/returned error 503/)).toBeInTheDocument();
  });

  it("waits when the site was checked a moment ago, and says so", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    let tries = 0;
    answers[`POST /api/monitors/${MONITOR_ID}/check`] = () => {
      if (tries++ === 0) return { status: 429, body: {}, headers: { "Retry-After": "2" } };
      return checkGives(() => result(true))();
    };
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText(/The next check starts in about 2 seconds/)).toBeInTheDocument();
    await heading("Your site is up. We're watching it now.");
  });

  it("does not take the verdict of a check that began before Check again for the new one", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    // Two checks are running: the newer one has one location's result, and neither has a verdict.
    const a = { ...result(false, { statusCode: 500 }), executionGroupId: "a" };
    const b = { ...result(true), executionGroupId: "b" };
    monitor = { status: "down", lastCheckAt: results[0].checkedAt };
    results = [b, a, ...results];
    await new Promise((resolve) => setTimeout(resolve, 100));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await heading("Checking harborgoods.example");
    await waitFor(() => expect(calls("POST", `/api/monitors/${MONITOR_ID}/check`)).toHaveLength(1));
    monitor = { status: "down", lastCheckAt: a.checkedAt };
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 2500))));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Checking harborgoods.example");
    monitor = {};
    results = [result(true), ...results];
    await heading("Your site is up. We're watching it now.");
  });

  it("offers a way on when each new check is refused as too soon", async () => {
    results = [result(false, { statusCode: 503 })];
    await start();
    await heading("Your site answered with an error");
    answers[`POST /api/monitors/${MONITOR_ID}/check`] = { status: 429, body: {}, headers: { "Retry-After": "1" } };
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await screen.findByText(/The next check starts in about 1 seconds/);
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }, { timeout: 4000 }));
    clock.mockRestore();
    await heading("We're watching harborgoods.example");
  });

  it("offers a way on when no result arrives within a minute", async () => {
    await start();
    await heading("Checking harborgoods.example");
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now + 61_000);
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }, { timeout: 4000 }));
    clock.mockRestore();
    await heading("We're watching harborgoods.example");
  });
});

describe("who sees the form", () => {
  it.each(["completed", "dismissed"] as const)("sends a %s setup to the dashboard, even when the project is empty", async (status) => {
    setup.state.status = status;
    renderPage();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(calls("POST", "/setup/lock")).toEqual([]);
  });

  it("sends a project that already has something in it to the dashboard", async () => {
    setup.projectEmpty = false;
    renderPage();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
  });

  it("sends someone who can only look to the dashboard", async () => {
    setup.permissions = { canEdit: false, canUpdateProject: false };
    preferences.seen = true;
    useProjectContext.mockReturnValue(project("project_viewer"));
    renderPage();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
  });

  it("opens an earlier unfinished draft with its address filled in", async () => {
    setup.state = { ...setup.state, status: "in_progress", currentStep: "alerts", draft: { app: { url: "https://shop.example/" } }, updatedAt: "2026-12-01T00:00:00.000Z" };
    preferences.seen = true;
    renderPage();
    await heading("What should we watch?");
    expect(screen.getByLabelText("Website address")).toHaveValue("https://shop.example/");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("sends a new invited member to the member page", async () => {
    useProjectContext.mockReturnValue(project("project_editor"));
    renderPage();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/setup/welcome"));
  });

  it("does not send a new owner there while the project is still loading", async () => {
    useProjectContext.mockReturnValue({ ...project(), currentProject: null });
    const view = renderPage();
    await waitFor(() => expect(calls("GET", "/api/me/preferences")).toHaveLength(1));
    await act(async () => undefined);
    expect(replace).not.toHaveBeenCalled();
    useProjectContext.mockReturnValue(project());
    view.rerender(<FirstRunPage />);
    await heading("What should we watch?");
  });
});

describe("one person at a time", () => {
  const holder = (sameUser: boolean) => ({ userId: "u2", userName: "Sam", lockedAt: new Date().toISOString(), sameUser, mine: false });

  it("stops the form while someone else sets up, and lets an admin take over after a wait", async () => {
    answers["POST /setup/lock"] = { status: 423, body: { lock: holder(false) } };
    renderPage();
    expect(await screen.findByText("Sam is setting up this project now.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start checking" })).toBeDisabled();
    answers["POST /setup/lock"] = ok({ lock: null });
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    expect(await screen.findByText(/You can start in \d+ seconds/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start checking" })).toBeDisabled();
  });

  it("lets the same person go on in this tab", async () => {
    answers["POST /setup/lock"] = { status: 423, body: { lock: holder(true) } };
    renderPage();
    const use = await screen.findByRole("button", { name: "Use this tab instead" });
    answers["POST /setup/lock"] = ok({ lock: null });
    fireEvent.click(use);
    await screen.findByText(/You can start in/);
    expect(calls("POST", "/setup/lock").at(-1)).toMatchObject({ reclaim: true, force: true });
  });

  it("does not offer Take over without the right to it", async () => {
    setup.permissions.canUpdateProject = false;
    answers["POST /setup/lock"] = { status: 423, body: { lock: holder(false) } };
    renderPage();
    await screen.findByText("Sam is setting up this project now.");
    expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
  });

  it("creates nothing when the lock was lost before the form was sent", async () => {
    renderPage();
    await heading("What should we watch?");
    await waitFor(() => expect(calls("POST", "/setup/lock")).toHaveLength(1));
    type(screen.getByLabelText("Website address"), "harborgoods.example");
    answers["POST /setup/lock"] = { status: 423, body: { lock: holder(true) } };
    fireEvent.click(screen.getByRole("button", { name: "Start checking" }));
    expect(await screen.findByText("Setup is open in another tab.")).toBeInTheDocument();
    expect(calls("POST", "/setup/address")).toEqual([]);
  });
});

describe("picking the project", () => {
  it("switches to the project in the link before it loads or locks anything", async () => {
    search = `project=${OTHER_ID}`;
    switchProject.mockImplementation(async () => {
      useProjectContext.mockReturnValue(project("org_owner", OTHER_ID));
      return true; // the real switch now replaces the document
    });
    const view = renderPage();
    await waitFor(() => expect(switchProject).toHaveBeenCalledWith(OTHER_ID, `/setup?project=${OTHER_ID}`));
    view.rerender(<FirstRunPage />);
    await act(async () => undefined);
    expect(screen.getByTestId("setup-skeleton")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/setup"))).toBe(false);
  });

  it("explains a failed switch and tries again", async () => {
    search = `project=${OTHER_ID}`;
    switchProject.mockResolvedValue(false);
    renderPage();
    await screen.findByText("The project could not be opened.");
    switchProject.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(switchProject).toHaveBeenCalledTimes(2));
  });

  it.each(["", `project=${PROJECT_ID}`])("asks again for the project of a fresh account, then stops and explains (%s)", (query) => {
    search = query;
    jest.useFakeTimers();
    try {
      // Like the real context: a refresh sets loading, then clears it.
      let loading = false;
      const toggling = jest.fn(() => {
        loading = true;
        view.rerender(<FirstRunPage />);
        setTimeout(() => {
          loading = false;
          view.rerender(<FirstRunPage />);
        }, 100);
        return Promise.resolve();
      });
      useProjectContext.mockImplementation(() => ({ currentProject: null, switchProject, refreshProjects: toggling, loading }));
      const view = renderPage();
      for (let i = 0; i < 40; i++) act(() => void jest.advanceTimersByTime(2000));
      expect(toggling).toHaveBeenCalledTimes(15);
      expect(screen.getByText("No project to set up")).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    [401, "Your session has ended"],
    [403, "You can't set up this project"],
  ])("explains a %i without a Retry that cannot help", async (status, title) => {
    answers["GET /setup"] = { status, body: {} };
    renderPage();
    expect(await screen.findByText(title, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("offers Retry when the state can't be loaded", async () => {
    answers["GET /setup"] = { status: 500, body: {} };
    renderPage();
    const retry = await screen.findByRole("button", { name: "Retry" }, { timeout: 4000 });
    delete answers["GET /setup"];
    fireEvent.click(retry);
    await heading("What should we watch?");
  });
});

describe("MemberWelcome", () => {
  it("counts a new member once, marks the page as seen and opens the dashboard", async () => {
    renderPage(<MemberWelcome screen={null} />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(calls("PUT", "/api/me/preferences")).toEqual([{ persona: null }]);
    expect(track.mock.calls).toEqual([["signup_finished", expect.objectContaining({ role: "member" })]]);
  });

  it("only opens the dashboard for someone who was here before, and when preferences can't be read", async () => {
    preferences.seen = true;
    const first = renderPage(<MemberWelcome screen={null} />);
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    first.unmount();
    answers["GET /api/me/preferences"] = { status: 500, body: {} };
    renderPage(<MemberWelcome screen={null} />);
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(calls("PUT", "/api/me/preferences")).toEqual([]);
    expect(track).not.toHaveBeenCalled();
  });

  const editor: MemberFirstScreen = { organizationName: "Harbor Goods", userName: "Sam Ortiz", role: "project_editor", projects: ["Storefront", "Checkout"], projectName: "Storefront", invitedBy: "Priya Nair", canBeOnCall: true };
  const settle = () => waitFor(() => expect(calls("PUT", "/api/me/preferences")).toHaveLength(1));

  it("shows an editor their projects and what on call means, saved as seen while it stays open", async () => {
    const view = renderPage(<MemberWelcome screen={editor} />);
    await heading("Welcome to Harbor Goods, Sam");
    expect(screen.getByText("You can create and edit in Storefront and Checkout.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "You're not on call yet" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open incidents" })).toBeNull();
    await settle();
    // A refresh of the page brings no screen, because it is saved as seen now.
    view.rerender(<MemberWelcome screen={null} />);
    await heading("Welcome to Harbor Goods, Sam");
    expect(replace).not.toHaveBeenCalled();
    expect(track.mock.calls).toEqual([["signup_finished", expect.objectContaining({ role: "member" })]]);
    fireEvent.click(screen.getByRole("button", { name: "Open Storefront" }));
    expect(replace).toHaveBeenCalledWith("/");
  });

  it("shows a viewer where to look, and nothing about being on call", async () => {
    renderPage(<MemberWelcome screen={{ ...editor, role: "project_viewer", projects: [], canBeOnCall: false }} />);
    await heading("Welcome to Harbor Goods, Sam");
    expect(screen.getByText("You can open every project. To change something, ask Priya for another role.")).toBeInTheDocument();
    expect(screen.queryByText(/on call/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "See what's working" }));
    fireEvent.click(screen.getByRole("button", { name: "Open incidents" }));
    expect(replace.mock.calls).toEqual([["/monitors"], ["/incidents"]]);
    await settle();
  });

  it("names only the projects of a person whose viewer role is limited, and copes without names", async () => {
    renderPage(<MemberWelcome screen={{ ...editor, userName: " ", role: "project_viewer", projects: ["A", "B", "C", "D"], invitedBy: null, canBeOnCall: false }} />);
    await heading("Welcome to Harbor Goods");
    expect(screen.getByText("You can open A, B and 2 more projects. To change something, ask an organization admin for another role.")).toBeInTheDocument();
    await settle();
  });

  it.each([
    ["org_admin", [], "You are an organization admin", "You can manage every project, all members and the settings."],
    ["project_admin", ["Storefront"], "You are a project admin", "You can create, edit and delete in Storefront, and manage settings and members there."],
  ] as const)("shows an %s what the role covers", async (role, projects, title, text) => {
    renderPage(<MemberWelcome screen={{ ...editor, role, projects: [...projects] }} />);
    expect(await screen.findByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
    await settle();
  });

  it("can't be left before the signup is counted and the screen is saved as seen", async () => {
    useAppConfig.mockReturnValue({ isSelfHosted: false, isFetched: false, error: null });
    const view = renderPage(<MemberWelcome screen={editor} />);
    await waitFor(() => expect(calls("GET", "/api/me/preferences")).toHaveLength(1));
    await act(async () => undefined);
    expect(screen.queryByRole("button")).toBeNull();
    expect(calls("PUT", "/api/me/preferences")).toEqual([]);
    useAppConfig.mockReturnValue({ isSelfHosted: false, isFetched: true, error: null });
    view.rerender(<MemberWelcome screen={editor} />);
    expect(await screen.findByRole("button", { name: "Skip" })).toBeInTheDocument();
    await settle();
    expect(track).toHaveBeenCalledTimes(1);
  });

  it("can be skipped, even when it can't be saved as seen", async () => {
    answers["PUT /api/me/preferences"] = { status: 500, body: {} };
    renderPage(<MemberWelcome screen={editor} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(replace).toHaveBeenCalledWith("/");
  });

  it("does not count someone with an account who joins another organization as a signup", async () => {
    preferences = { persona: "qa", seen: true };
    renderPage(<MemberWelcome screen={editor} />);
    await settle();
    expect(calls("PUT", "/api/me/preferences")).toEqual([{ persona: "qa" }]);
    expect(track).not.toHaveBeenCalled();
  });

  it("shows the screen but saves nothing when preferences can't be read", async () => {
    answers["GET /api/me/preferences"] = { status: 500, body: {} };
    renderPage(<MemberWelcome screen={editor} />);
    await heading("Welcome to Harbor Goods, Sam");
    await act(async () => undefined);
    expect(calls("PUT", "/api/me/preferences")).toEqual([]);
  });
});
