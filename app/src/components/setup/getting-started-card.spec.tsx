import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { FEATURES, makeResponse } from "./test-fixtures";
import { createWrapper } from "./test-wrapper";
import { ChecklistLauncher, DashboardGettingStarted } from "./getting-started-card";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContextSafe: jest.fn() }));

const { useAppConfig } = jest.requireMock("@/hooks/use-app-config") as { useAppConfig: jest.Mock };
const { useProjectContextSafe } = jest.requireMock("@/hooks/use-project-context") as { useProjectContextSafe: jest.Mock };
const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } };

const fetchMock = jest.fn();
beforeEach(() => {
  fetchMock.mockReset();
  toast.error.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
  useAppConfig.mockReturnValue({ setupFeatures: FEATURES });
  useProjectContextSafe.mockReturnValue({ currentProject: { id: "p-1" } });
});

const items = Array.from({ length: 8 }, (_, i) => ({ key: `k${i}`, group: "watch" as const, title: `Item ${i}`, done: i < 2, href: `/x${i}` }));

describe("ChecklistLauncher", () => {
  const checklist = { items, done: 2, total: 8, nextSteps: [] };
  beforeEach(() => {
    localStorage.clear();
    window.matchMedia = jest.fn().mockReturnValue({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }) as unknown as typeof window.matchMedia;
  });

  it("starts collapsed once started, with progress in its accessible name", () => {
    render(<ChecklistLauncher checklist={checklist} status="in_progress" canEdit projectId="p-1" onDismiss={jest.fn()} />);
    const pill = screen.getByRole("button", { name: "Getting started, 2 of 8 done" });
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("getting-started-panel")).toBeNull();
  });

  it("opens to the next incomplete items, a full-setup link and Hide checklist", () => {
    const onDismiss = jest.fn();
    render(<ChecklistLauncher checklist={checklist} status="in_progress" canEdit projectId="p-1" onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: /Getting started/ }));
    expect(screen.getAllByRole("link", { name: /Item/ }).map((l) => l.textContent)).toEqual(["Item 2", "Item 3", "Item 4", "Item 5", "Item 6"]);
    expect(screen.getByText("2 done, 1 more in full setup")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open full setup" }).getAttribute("href")).toBe("/setup?project=p-1");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    fireEvent.click(screen.getByRole("button", { name: "Hide checklist" }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it("opens itself once on the first visit to a project that has not started, then remembers the choice", () => {
    const first = render(<ChecklistLauncher checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(screen.getByRole("link", { name: "Start setup" })).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("getting-started-panel"), { key: "Escape" });
    expect(screen.queryByTestId("getting-started-panel")).toBeNull();
    first.unmount();
    render(<ChecklistLauncher checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(screen.queryByTestId("getting-started-panel")).toBeNull();
  });

  it("does not take focus when it opens itself, and skips the automatic open on small screens", () => {
    const { unmount } = render(<ChecklistLauncher checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(screen.getByTestId("getting-started-panel")).toBeTruthy();
    expect(screen.getByRole("dialog").getAttribute("aria-labelledby")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    unmount();
    localStorage.clear();
    window.matchMedia = jest.fn().mockReturnValue({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }) as unknown as typeof window.matchMedia;
    render(<ChecklistLauncher checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(screen.queryByTestId("getting-started-panel")).toBeNull();
  });

  it("closes and remembers it when a link is followed", () => {
    render(<ChecklistLauncher checklist={checklist} status="in_progress" canEdit projectId="p-1" />);
    fireEvent.click(screen.getByRole("button", { name: /Getting started/ }));
    fireEvent.click(screen.getByRole("link", { name: "Item 2" }));
    expect(screen.queryByTestId("getting-started-panel")).toBeNull();
    expect(localStorage.getItem("supercheck:setup-launcher-open:p-1")).toBe("0");
  });

  it("says so when every item is done", () => {
    const all = items.map((i) => ({ ...i, done: true }));
    render(<ChecklistLauncher checklist={{ items: all, done: 8, total: 8, nextSteps: [] }} status="in_progress" canEdit projectId="p-1" />);
    fireEvent.click(screen.getByRole("button", { name: /Getting started/ }));
    expect(screen.getByText("Every item is done.")).toBeTruthy();
  });

  it("uses a bottom sheet on small screens", () => {
    window.matchMedia = jest.fn().mockReturnValue({ matches: true, addEventListener: jest.fn(), removeEventListener: jest.fn() }) as unknown as typeof window.matchMedia;
    render(<ChecklistLauncher checklist={checklist} status="in_progress" canEdit projectId="p-1" />);
    fireEvent.click(screen.getByRole("button", { name: /Getting started/ }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(localStorage.getItem("supercheck:setup-launcher-open:p-1")).toBe("0");
  });

  it("is read-only for viewers", () => {
    render(<ChecklistLauncher checklist={{ items: [], done: 0, total: 0, nextSteps: [] }} status="not_started" canEdit={false} projectId="p-1" />);
    expect(screen.getByRole("link", { name: "View checklist" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hide checklist" })).toBeNull();
  });
});

describe("DashboardGettingStarted", () => {
  const fallback = <p>Empty state</p>;
  const reply = (response: ReturnType<typeof makeResponse>) => fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => response });
  const launcher = () => screen.queryByTestId("getting-started-launcher");
  // Fetch called is not enough: wait until the response has been parsed and the query settled.
  const settled = async () => {
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(fetchMock.mock.results.every((r) => r.type === "return")).toBe(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
  };
  beforeEach(() => {
    localStorage.clear();
    window.matchMedia = jest.fn().mockReturnValue({ matches: false, addEventListener: jest.fn(), removeEventListener: jest.fn() }) as unknown as typeof window.matchMedia;
  });

  it("keeps the empty state and adds the launcher while setup is open", async () => {
    reply(makeResponse());
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    expect(screen.getByText("Empty state")).toBeTruthy();
    expect(await screen.findByTestId("getting-started-launcher")).toBeTruthy();
    expect(screen.getByText("Empty state")).toBeTruthy();
  });

  it.each(["completed", "dismissed"] as const)("shows no launcher when setup is %s", async (status) => {
    reply(makeResponse({}, { status }));
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    expect(await screen.findByText("Empty state")).toBeTruthy();
    await settled();
    expect(launcher()).toBeNull();
  });

  it("follows the sidebar rule: not started shows the launcher only when the project is empty", async () => {
    reply({ ...makeResponse({}, { status: "not_started" }), projectEmpty: false });
    const first = render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    await settled();
    expect(launcher()).toBeNull();
    first.unmount();
    reply({ ...makeResponse({}, { status: "not_started" }), projectEmpty: true });
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    expect(await screen.findByTestId("getting-started-launcher")).toBeTruthy();
  });

  it("shows only the fallback when the flag is off, with no project, or on error", async () => {
    const { Wrapper } = createWrapper();
    useAppConfig.mockReturnValue({ setupFeatures: { ...FEATURES, setup: false } });
    const { unmount } = render(<DashboardGettingStarted fallback={fallback} />, { wrapper: Wrapper });
    expect(screen.getByText("Empty state")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();

    useAppConfig.mockReturnValue({ setupFeatures: FEATURES });
    useProjectContextSafe.mockReturnValue(null);
    const second = render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    expect(screen.getByText("Empty state")).toBeTruthy();
    second.unmount();

    useProjectContextSafe.mockReturnValue({ currentProject: { id: "p-1" } });
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    // The hook retries once (1 s) before reporting the error.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(launcher()).toBeNull();
  });

  const hide = async () => fireEvent.click(await screen.findByRole("button", { name: "Hide checklist" }));

  it("hides with a PUT and then removes the launcher", async () => {
    const open = makeResponse({}, { updatedAt: "t1" });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => open });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { status: "dismissed", updatedAt: "t2" }) });
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    fireEvent.click(await screen.findByTestId("getting-started-launcher"));
    await hide();
    await waitFor(() => expect(launcher()).toBeNull());
    expect(screen.getByText("Empty state")).toBeTruthy();
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ expectedUpdatedAt: "t1", status: "dismissed" });
  });

  it("sends one dismissal when Hide checklist is clicked twice", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { updatedAt: "t1" }) });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { status: "dismissed", updatedAt: "t2" }) });
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    fireEvent.click(await screen.findByTestId("getting-started-launcher"));
    const button = await screen.findByRole("button", { name: "Hide checklist" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(launcher()).toBeNull());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("tells the user when hiding fails", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse() });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: "conflict" }) });
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    fireEvent.click(await screen.findByTestId("getting-started-launcher"));
    await hide();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(launcher()).toBeTruthy();
    // The failed write invalidates the setup query, so a third request refetches the current state.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2][1]?.method).toBeUndefined();
  });

  it("says setup is open elsewhere when the lock blocks hiding", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse() });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 423, json: async () => ({ error: "locked" }) });
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    fireEvent.click(await screen.findByTestId("getting-started-launcher"));
    await hide();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/open in another tab/)));
  });

  it("names the other person when they hold the setup lock", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse() });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 423, json: async () => ({ error: "locked", lock: { userName: "Priya Shah", mine: false } }) });
    render(<DashboardGettingStarted fallback={fallback} />, { wrapper: createWrapper().Wrapper });
    fireEvent.click(await screen.findByTestId("getting-started-launcher"));
    await hide();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Priya Shah is running setup now/)));
  });
});
