import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { FEATURES, makeResponse } from "./test-fixtures";
import { createWrapper } from "./test-wrapper";
import { SetupGuideButton } from "./setup-guide";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("next/navigation", () => ({ usePathname: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContextSafe: jest.fn() }));

const { usePathname } = jest.requireMock("next/navigation") as { usePathname: jest.Mock };
const { useAppConfig } = jest.requireMock("@/hooks/use-app-config") as { useAppConfig: jest.Mock };
const { useProjectContextSafe } = jest.requireMock("@/hooks/use-project-context") as { useProjectContextSafe: jest.Mock };
const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } };

const KEY = "supercheck:setup-launcher-open:p-1";
type Summary = { status: string; done: number; total: number; projectEmpty: boolean };

// The button reads the light summary first; the full checklist (`fetchMock`) loads only when the sheet opens.
const fetchMock = jest.fn();
const summaryMock = jest.fn();
let summary: Summary;
const reply = (summaryOverride: Partial<Summary>, full = makeResponse()) => {
  summary = { status: "in_progress", done: 1, total: 2, projectEmpty: true, ...summaryOverride };
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => full });
};
const small = (matches: boolean) => {
  window.matchMedia = jest.fn().mockReturnValue({ matches, addEventListener: jest.fn(), removeEventListener: jest.fn() }) as unknown as typeof window.matchMedia;
};

beforeEach(() => {
  fetchMock.mockReset();
  summaryMock.mockReset();
  toast.error.mockReset();
  localStorage.clear();
  small(false);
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
  reply({});
});

const panel = () => screen.queryByTestId("getting-started-panel");
const launcher = () => screen.queryByTestId("getting-started-launcher");
const show = () => render(<SetupGuideButton />, { wrapper: createWrapper().Wrapper });
const settled = async () => {
  await waitFor(() => expect(summaryMock).toHaveBeenCalled());
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
};
const openIt = async () => fireEvent.click(await screen.findByTestId("getting-started-launcher"));
const hide = async () => fireEvent.click(await screen.findByRole("button", { name: "Hide guide" }));

describe("SetupGuideButton", () => {
  it("renders from the summary and loads the full checklist only when opened", async () => {
    show();
    const button = await screen.findByRole("button", { name: "Setup guide 1/2" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.textContent).toContain("1/2");
    await settled();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByRole("dialog", { name: "Setup guide" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lists every item, done ones as text and open ones as links", async () => {
    show();
    await openIt();
    expect(await screen.findByRole("link", { name: /Alert channel/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Uptime and SSL monitors/ })).toBeNull();
    expect(screen.getByText("Uptime and SSL monitors").parentElement?.textContent).toContain("(done)");
    expect(screen.getByText("1 of 2 done")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open full setup" }).getAttribute("href")).toBe("/setup?project=p-1");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
  });

  it("closes when a link is followed, and when Escape is pressed", async () => {
    show();
    await openIt();
    fireEvent.click(await screen.findByRole("link", { name: /Alert channel/ }));
    expect(panel()).toBeNull();
    fireEvent.click(launcher()!);
    fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
    expect(panel()).toBeNull();
  });

  it("shows a loading note, then an error note, while the full checklist is not there", async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    const first = show();
    await openIt();
    expect(await screen.findByText("Loading…")).toBeTruthy();
    first.unmount();
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    show();
    await openIt();
    expect(await screen.findByText("Could not load the checklist.", {}, { timeout: 4000 })).toBeTruthy();
  });

  it("closes an automatically opened sheet when the button is clicked", async () => {
    reply({ status: "not_started", done: 0 });
    show();
    await screen.findByTestId("getting-started-panel");
    fireEvent.pointerDown(launcher()!);
    fireEvent.click(launcher()!);
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("is read-only for viewers", async () => {
    const full = makeResponse();
    full.permissions.canEdit = false;
    reply({}, full);
    show();
    await openIt();
    expect(await screen.findByRole("link", { name: "View checklist" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hide guide" })).toBeNull();
  });

  describe("automatic open", () => {
    const notStarted = { status: "not_started", done: 0 };

    it("opens once on the first dashboard visit, without an overlay or taking focus, and not again after a reload", async () => {
      reply(notStarted);
      const first = show();
      expect(await screen.findByTestId("getting-started-panel")).toBeTruthy();
      expect(document.querySelector("[data-slot=sheet-overlay]")).toBeNull();
      expect(panel()!.contains(document.activeElement)).toBe(false);
      first.unmount();
      show();
      await screen.findByTestId("getting-started-launcher");
      expect(panel()).toBeNull();
    });

    it("opens when a first load on another page then reaches the dashboard in the same layout", async () => {
      reply(notStarted);
      usePathname.mockReturnValue("/monitors");
      const view = show();
      await screen.findByTestId("getting-started-launcher");
      expect(panel()).toBeNull();
      usePathname.mockReturnValue("/");
      view.rerender(<SetupGuideButton />);
      expect(await screen.findByTestId("getting-started-panel")).toBeTruthy();
      expect(localStorage.getItem(KEY)).toBe("1");
    });

    it("opens for a new project in an org that already has done items (org-level ticks)", async () => {
      reply({ status: "not_started", done: 3, total: 11 });
      show();
      expect(await screen.findByTestId("getting-started-panel")).toBeTruthy();
    });

    it("does not open when setup is already in progress", async () => {
      show();
      await screen.findByTestId("getting-started-launcher");
      expect(panel()).toBeNull();
    });

    it("does not open on a deep link or on small screens, and a deep link does not use up the first open", async () => {
      reply(notStarted);
      usePathname.mockReturnValue("/monitors");
      const deep = show();
      await screen.findByTestId("getting-started-launcher");
      expect(panel()).toBeNull();
      expect(localStorage.getItem(KEY)).toBeNull();
      deep.unmount();

      small(true);
      usePathname.mockReturnValue("/");
      const phone = show();
      await screen.findByTestId("getting-started-launcher");
      expect(panel()).toBeNull();
      expect(localStorage.getItem(KEY)).toBeNull();
      phone.unmount();

      small(false);
      show();
      expect(await screen.findByTestId("getting-started-panel")).toBeTruthy();
    });

    it("stays closed when storage is blocked", async () => {
      reply(notStarted);
      const spy = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      show();
      await screen.findByTestId("getting-started-launcher");
      expect(panel()).toBeNull();
      spy.mockRestore();
    });
  });

  describe("visibility", () => {
    it.each(["completed", "dismissed"])("shows nothing when setup is %s", async (status) => {
      reply({ status });
      show();
      await settled();
      expect(launcher()).toBeNull();
    });

    it("shows nothing on the setup page, without any request", () => {
      usePathname.mockReturnValue("/setup");
      show();
      expect(launcher()).toBeNull();
      expect(summaryMock).not.toHaveBeenCalled();
    });

    it("follows the sidebar rule: not started shows the button only when the project is empty", async () => {
      reply({ status: "not_started", projectEmpty: false });
      const first = show();
      await settled();
      expect(launcher()).toBeNull();
      first.unmount();
      reply({ status: "not_started", projectEmpty: true });
      show();
      expect(await screen.findByTestId("getting-started-launcher")).toBeTruthy();
    });

    it("shows nothing when the flag is off or there is no project", () => {
      useAppConfig.mockReturnValue({ setupFeatures: { ...FEATURES, setup: false } });
      const { unmount } = show();
      expect(launcher()).toBeNull();
      expect(summaryMock).not.toHaveBeenCalled();
      unmount();
      useAppConfig.mockReturnValue({ setupFeatures: FEATURES });
      useProjectContextSafe.mockReturnValue(null);
      show();
      expect(launcher()).toBeNull();
    });

    it("holds the button's place while the summary loads", () => {
      global.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
      const { container } = show();
      expect(launcher()).toBeNull();
      expect(container.querySelector('div[aria-hidden="true"]')).toBeTruthy();
    });
  });

  describe("Hide guide", () => {
    it("hides with a PUT, removes the button and clears the stored state", async () => {
      reply({}, makeResponse({}, { updatedAt: "t1" }));
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { updatedAt: "t1" }) });
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { status: "dismissed", updatedAt: "t2" }) });
      show();
      await openIt();
      expect(localStorage.getItem(KEY)).toBe("1");
      await hide();
      await waitFor(() => expect(launcher()).toBeNull());
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ expectedUpdatedAt: "t1", status: "dismissed" });
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it("sends one dismissal when clicked twice", async () => {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { updatedAt: "t1" }) });
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse({}, { status: "dismissed", updatedAt: "t2" }) });
      show();
      await openIt();
      const button = await screen.findByRole("button", { name: "Hide guide" });
      fireEvent.click(button);
      fireEvent.click(button);
      await waitFor(() => expect(launcher()).toBeNull());
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("tells the user when hiding fails and refetches", async () => {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse() });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: "conflict" }) });
      show();
      await openIt();
      await hide();
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(launcher()).toBeTruthy();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      expect(fetchMock.mock.calls[2][1]?.method).toBeUndefined();
    });

    it("says setup is open elsewhere when the lock blocks hiding", async () => {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse() });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 423, json: async () => ({ error: "locked" }) });
      show();
      await openIt();
      await hide();
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/open in another tab/)));
    });

    it("names the other person when they hold the setup lock", async () => {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => makeResponse() });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 423, json: async () => ({ error: "locked", lock: { userName: "Priya Shah", mine: false } }) });
      show();
      await openIt();
      await hide();
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Priya Shah is running setup now/)));
    });
  });
});
