import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { FEATURES, makeResponse } from "./test-fixtures";
import { createWrapper } from "./test-wrapper";
import { SetupGuide, SetupGuideButton } from "./setup-guide";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("next/navigation", () => ({ usePathname: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContextSafe: jest.fn() }));

const { usePathname } = jest.requireMock("next/navigation") as { usePathname: jest.Mock };
const { useAppConfig } = jest.requireMock("@/hooks/use-app-config") as { useAppConfig: jest.Mock };
const { useProjectContextSafe } = jest.requireMock("@/hooks/use-project-context") as { useProjectContextSafe: jest.Mock };
const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } };

const fetchMock = jest.fn();
// The light summary the button reads first; tests set it with `reply` (default: setup in progress on an empty project).
const summaryMock = jest.fn();
let summary: { status: string; done: number; total: number; projectEmpty: boolean };
beforeEach(() => {
  fetchMock.mockReset();
  summaryMock.mockReset();
  summary = { status: "in_progress", done: 1, total: 2, projectEmpty: true };
  toast.error.mockReset();
  global.fetch = ((url: string, init?: RequestInit) => {
    if (String(url).includes("summary=1")) {
      summaryMock();
      return Promise.resolve({ ok: true, status: 200, json: async () => summary });
    }
    return fetchMock(url, init);
  }) as unknown as typeof fetch;
  usePathname.mockReturnValue("/");
  useAppConfig.mockReturnValue({ setupFeatures: FEATURES });
  useProjectContextSafe.mockReturnValue({ currentProject: { id: "p-1" } });
});

const items = Array.from({ length: 8 }, (_, i) => ({ key: `k${i}`, group: "watch" as const, title: `Item ${i}`, done: i < 2, href: `/x${i}` }));

const panel = () => screen.queryByTestId("getting-started-panel");
const launcher = () => screen.queryByTestId("getting-started-launcher");
const small = (matches: boolean) => {
  window.matchMedia = jest.fn().mockReturnValue({ matches, addEventListener: jest.fn(), removeEventListener: jest.fn() }) as unknown as typeof window.matchMedia;
};
const KEY = "supercheck:setup-launcher-open:p-1";

describe("SetupGuide", () => {
  const checklist = { items, done: 2, total: 8, nextSteps: [] };
  beforeEach(() => {
    localStorage.clear();
    small(false);
  });

  it("starts closed once started, with progress in its accessible name", () => {
    render(<SetupGuide checklist={checklist} status="in_progress" canEdit projectId="p-1" onHide={jest.fn()} />);
    const button = screen.getByRole("button", { name: "Setup guide, 2 of 8 done" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.textContent).toContain("2/8");
    expect(panel()).toBeNull();
  });

  it("lists every item, done ones as plain text and open ones as links", () => {
    const onHide = jest.fn();
    render(<SetupGuide checklist={checklist} status="in_progress" canEdit projectId="p-1" onHide={onHide} />);
    fireEvent.click(launcher()!);
    expect(screen.getByRole("dialog", { name: "Setup guide" })).toBeTruthy();
    expect(screen.getByText("2 of 8 done")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: /Item \d/ })).toHaveLength(6);
    expect(screen.queryByRole("link", { name: /Item 0/ })).toBeNull();
    expect(screen.getByText("Item 0").parentElement?.textContent).toContain("(done)");
    expect(screen.getByRole("link", { name: "Open full setup" }).getAttribute("href")).toBe("/setup?project=p-1");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    fireEvent.click(screen.getByRole("button", { name: "Hide guide" }));
    expect(onHide).toHaveBeenCalled();
  });

  it("opens itself once on the first visit to a project that has not started, then remembers the choice", () => {
    const first = render(<SetupGuide checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(panel()).toBeTruthy();
    expect(localStorage.getItem(KEY)).toBe("1");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(panel()).toBeNull();
    expect(localStorage.getItem(KEY)).toBe("0");
    first.unmount();
    render(<SetupGuide checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(panel()).toBeNull();
  });

  it("does not open itself on small screens", () => {
    small(true);
    render(<SetupGuide checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(panel()).toBeNull();
    expect(localStorage.getItem(KEY)).toBe("0");
  });

  it("does not open itself on a deep link, and stays closed when storage is blocked", () => {
    usePathname.mockReturnValue("/monitors");
    const first = render(<SetupGuide checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(panel()).toBeNull();
    first.unmount();
    usePathname.mockReturnValue("/");
    const spy = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    render(<SetupGuide checklist={{ ...checklist, done: 0 }} status="not_started" canEdit projectId="p-1" />);
    expect(panel()).toBeNull();
    spy.mockRestore();
  });

  it("closes and remembers it when a link is followed", () => {
    render(<SetupGuide checklist={checklist} status="in_progress" canEdit projectId="p-1" />);
    fireEvent.click(launcher()!);
    fireEvent.click(screen.getByRole("link", { name: /Item 2/ }));
    expect(panel()).toBeNull();
    expect(localStorage.getItem(KEY)).toBe("0");
  });

  it("is read-only for viewers", () => {
    render(<SetupGuide checklist={{ items: [], done: 0, total: 0, nextSteps: [] }} status="not_started" canEdit={false} projectId="p-1" />);
    // Not started, so it opens itself.
    expect(screen.getByRole("link", { name: "View checklist" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hide guide" })).toBeNull();
  });
});

describe("SetupGuideButton", () => {
  const reply = (response: ReturnType<typeof makeResponse> & { projectEmpty?: boolean }) => {
    summary = { status: response.state.status, done: response.checklist.done, total: response.checklist.total, projectEmpty: response.projectEmpty ?? true };
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => response });
  };
  // The summary request is not enough: wait until its response has been parsed and the query settled.
  const settled = async () => {
    await waitFor(() => expect(summaryMock).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
  };
  beforeEach(() => {
    localStorage.clear();
    small(false);
  });

  it("shows the button while setup is open", async () => {
    reply(makeResponse());
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    expect(await screen.findByTestId("getting-started-launcher")).toBeTruthy();
  });

  it.each(["completed", "dismissed"] as const)("shows nothing when setup is %s", async (status) => {
    reply(makeResponse({}, { status }));
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    await settled();
    expect(launcher()).toBeNull();
  });

  it("shows nothing on the setup page", async () => {
    usePathname.mockReturnValue("/setup");
    reply(makeResponse());
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    expect(launcher()).toBeNull();
    expect(summaryMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loads the full checklist only while the button shows", async () => {
    reply(makeResponse({}, { status: "completed" }));
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    await settled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("follows the sidebar rule: not started shows the button only when the project is empty", async () => {
    reply({ ...makeResponse({}, { status: "not_started" }), projectEmpty: false });
    const first = render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    await settled();
    expect(launcher()).toBeNull();
    first.unmount();
    reply({ ...makeResponse({}, { status: "not_started" }), projectEmpty: true });
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    expect(await screen.findByTestId("getting-started-launcher")).toBeTruthy();
  });

  it("shows nothing when the flag is off, with no project, or on error", async () => {
    useAppConfig.mockReturnValue({ setupFeatures: { ...FEATURES, setup: false } });
    const { unmount } = render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    expect(launcher()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();

    useAppConfig.mockReturnValue({ setupFeatures: FEATURES });
    useProjectContextSafe.mockReturnValue(null);
    const second = render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    expect(launcher()).toBeNull();
    second.unmount();

    useProjectContextSafe.mockReturnValue({ currentProject: { id: "p-1" } });
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    // The hook retries once (1 s) before reporting the error.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 4000 });
    expect(launcher()).toBeNull();
  });

  const open = async () => fireEvent.click(await screen.findByTestId("getting-started-launcher"));
  const hide = async () => fireEvent.click(await screen.findByRole("button", { name: "Hide guide" }));

  it("hides with a PUT and then removes the button", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { updatedAt: "t1" }) });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { status: "dismissed", updatedAt: "t2" }) });
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    await open();
    await hide();
    await waitFor(() => expect(launcher()).toBeNull());
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ expectedUpdatedAt: "t1", status: "dismissed" });
  });

  it("sends one dismissal when Hide guide is clicked twice", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { updatedAt: "t1" }) });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { status: "dismissed", updatedAt: "t2" }) });
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    await open();
    const button = await screen.findByRole("button", { name: "Hide guide" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(launcher()).toBeNull());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("tells the user when hiding fails", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse() });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: "conflict" }) });
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    await open();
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
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    await open();
    await hide();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/open in another tab/)));
  });

  it("names the other person when they hold the setup lock", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse() });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 423, json: async () => ({ error: "locked", lock: { userName: "Priya Shah", mine: false } }) });
    render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
    await open();
    await hide();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Priya Shah is running setup now/)));
  });
});
