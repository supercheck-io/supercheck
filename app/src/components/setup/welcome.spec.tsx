import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { FEATURES } from "./test-fixtures";
import { createWrapper } from "./test-wrapper";
import { Welcome } from "./welcome";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: jest.fn() }));
jest.mock("@/lib/analytics/track", () => ({ track: jest.fn(() => Promise.resolve(true)), isTracking: jest.fn(() => true) }));
const { track, isTracking } = jest.requireMock("@/lib/analytics/track") as { track: jest.Mock; isTracking: jest.Mock };
const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } };
const { useAppConfig } = jest.requireMock("@/hooks/use-app-config") as { useAppConfig: jest.Mock };

const fetchMock = jest.fn();
beforeEach(() => {
  sessionStorage.clear();
  track.mockClear();
  fetchMock.mockReset();
  toast.error.mockReset();
  useAppConfig.mockReturnValue({ setupFeatures: FEATURES, isFetched: true });
  global.fetch = fetchMock as unknown as typeof fetch;
});
const respond = (body: unknown, status = 200) => fetchMock.mockResolvedValue({ ok: status < 400, status, json: async () => body });

describe("Welcome", () => {
  it("counts signup_finished once per tab, even when the step is reloaded", () => {
    const { Wrapper } = createWrapper();
    const first = render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: Wrapper });
    first.unmount();
    render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
    expect(track.mock.calls.filter(([name]) => name === "signup_finished")).toHaveLength(1);
  });

  it("drops the marker when PostHog could not take the event, so a reload counts the signup", async () => {
    track.mockImplementationOnce(() => Promise.resolve(false));
    render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
    await waitFor(() => expect(sessionStorage.getItem("sc_signup_finished_sent")).toBeNull());
  });

  it("writes nothing to session storage when analytics is not running", () => {
    isTracking.mockReturnValueOnce(false);
    render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
    expect(sessionStorage.length).toBe(0);
    expect(track.mock.calls.filter(([name]) => name === "signup_finished")).toHaveLength(0);
  });

  it("renders the four personas and Default as a radio group and keeps Start setup off until one is picked", () => {
    const { Wrapper } = createWrapper();
    render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: Wrapper });
    expect(screen.getByRole("radiogroup")).toBeTruthy();
    expect(screen.getAllByRole("radio").map((r) => r.id)).toEqual(["persona-developer", "persona-sre", "persona-qa", "persona-leader", "persona-default"]);
    expect(screen.getByText("SRE and platform")).toBeTruthy();
    expect(screen.getByText("Let's set up Web App. What will you mostly do here?")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Start setup/ })).toBeDisabled();
  });

  it("lets an invited member go to the dashboard without picking (no persona, like Skip)", async () => {
    respond({ persona: null, seen: true });
    const onDone = jest.fn();
    const { Wrapper } = createWrapper();
    render(<Welcome mode="member" projectName="Web App" onDone={onDone} />, { wrapper: Wrapper });
    expect(screen.getAllByRole("radio").every((r) => !(r as HTMLInputElement).checked && r.getAttribute("aria-checked") !== "true")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Go to dashboard" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ persona: null });
  });

  it("saves the picked persona and continues", async () => {
    respond({ persona: "qa", seen: true });
    const onDone = jest.fn();
    const { Wrapper, client } = createWrapper();
    render(<Welcome mode="creator" projectName="Web App" onDone={onDone} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByRole("radio", { name: /QA engineers/ }));
    fireEvent.click(screen.getByRole("button", { name: /Start setup/ }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ persona: "qa", setupEmails: true });
    expect(client.getQueryData(["user-preferences"])).toEqual({ persona: "qa", seen: true });
  });

  it("Skip saves no persona", async () => {
    respond({ persona: null, seen: true });
    const onDone = jest.fn();
    const { Wrapper } = createWrapper();
    render(<Welcome mode="creator" projectName="Web App" onDone={onDone} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ persona: null, setupEmails: true });
  });

  it("asks invited members the persona question only", async () => {
    respond({ persona: "sre", seen: true });
    const onDone = jest.fn();
    const { Wrapper } = createWrapper();
    render(<Welcome mode="member" projectName="Web App" organizationName="Acme" onDone={onDone} />, { wrapper: Wrapper });
    expect(screen.getByText("You joined Acme. What will you mostly do here?")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Start setup/ })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /SRE and platform/ }));
    fireEvent.click(screen.getByRole("button", { name: "Go to dashboard" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it("change mode preselects the saved persona, saves a new one and cancels without saving", async () => {
    respond({ persona: "qa", seen: true });
    const onDone = jest.fn();
    const { Wrapper } = createWrapper();
    render(<Welcome mode="change" initialPersona="sre" projectName="Web App" onDone={onDone} />, { wrapper: Wrapper });
    expect(screen.getByText("Choose your focus")).toBeTruthy();
    expect(screen.getByRole("radio", { name: /SRE and platform/ })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: /QA engineers/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ persona: "qa" });
    // "Default" clears a saved persona.
    fetchMock.mockClear();
    fireEvent.click(screen.getByRole("radio", { name: /A bit of everything/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ persona: null });
    onDone.mockClear();
    fetchMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onDone).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("change mode with no saved persona preselects Default, and each card previews its setup order", () => {
    const { Wrapper } = createWrapper();
    render(<Welcome mode="change" projectName="Web App" onDone={jest.fn()} />, { wrapper: Wrapper });
    expect(screen.getByRole("radio", { name: /A bit of everything/ })).toBeChecked();
    expect(screen.queryByRole("button", { name: "No preference" })).toBeNull();
    const sre = screen.getByRole("radio", { name: /SRE and platform/ }).closest("label")!;
    expect(sre).not.toHaveTextContent("Sidebar");
    expect(sre).toHaveTextContent("Setup starts with1Your app2Alerts3Monitors");
  });

  it("leaves a step whose feature is off out of the preview, like the wizard", () => {
    useAppConfig.mockReturnValue({ setupFeatures: { ...FEATURES, aiTests: false } });
    render(<Welcome mode="change" projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
    const qa = screen.getByRole("radio", { name: /QA engineers/ }).closest("label")!;
    expect(qa).toHaveTextContent("Setup starts with1Your app2Alerts3Monitors");
  });

  it("does not touch the cached preferences until Save, and Cancel saves nothing", () => {
    const onDone = jest.fn();
    const { Wrapper, client } = createWrapper();
    client.setQueryData(["user-preferences"], { persona: "sre", seen: true });
    render(<Welcome mode="change" initialPersona="sre" projectName="Web App" onDone={onDone} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByRole("radio", { name: /QA engineers/ }));
    expect(client.getQueryData(["user-preferences"])).toEqual({ persona: "sre", seen: true });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onDone).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to a generic organization name and tells the user when saving fails", async () => {
    respond({ error: "nope" }, 500);
    const onDone = jest.fn();
    const { Wrapper } = createWrapper();
    render(<Welcome mode="member" projectName="Web App" onDone={onDone} />, { wrapper: Wrapper });
    expect(screen.getByText(/You joined the organization/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not save your choice. Try again."));
    expect(onDone).not.toHaveBeenCalled();
  });

  describe("setup email choice", () => {
    const box = () => screen.queryByRole("checkbox", { name: "Don't email me setup reminders or tips" });

    it("lets an impersonating admin continue without saving the person's answers", async () => {
      respond({ error: "impersonated" }, 403);
      const onDone = jest.fn();
      const { Wrapper, client } = createWrapper();
      render(<Welcome mode="creator" projectName="Web App" onDone={onDone} />, { wrapper: Wrapper });
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(toast.error).toHaveBeenCalledWith("Preferences weren’t saved because you’re impersonating this user.");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(["user-preferences"])).toBeUndefined();
    });

    it.each([403, 503])("keeps the question open for other errors (%s)", async (status) => {
      respond({ error: "Session error" }, status);
      const onDone = jest.fn();
      render(<Welcome mode="creator" projectName="Web App" onDone={onDone} />, { wrapper: createWrapper().Wrapper });
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not save your choice. Try again."));
      expect(onDone).not.toHaveBeenCalled();
    });

    it("cannot be changed while the answer is being saved, because the change would be lost", async () => {
      fetchMock.mockReturnValue(new Promise(() => {}));
      render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
      const box = screen.getByRole("checkbox", { name: /Don't email me/ });
      expect(box).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
      await waitFor(() => expect(box).toBeDisabled());
    });

    it.each(["Start setup", "Skip"])("starts unticked, and a tick is saved as a no with %s", async (button) => {
      respond({ persona: null, seen: true });
      render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
      expect(box()).not.toBeChecked();
      fireEvent.click(box()!);
      fireEvent.click(screen.getByRole("radio", { name: /QA engineers/ }));
      fireEvent.click(screen.getByRole("button", { name: button }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ setupEmails: false });
    });

    it.each([
      ["an invited member", "member" as const, { isFetched: true }],
      ["a later change of focus", "change" as const, { isFetched: true }],
      ["a self-hosted install", "creator" as const, { isFetched: true, isSelfHosted: true }],
      ["an install whose configuration failed to load", "creator" as const, { isFetched: true, isSelfHosted: false, error: new Error("offline") }],
      ["a config that has not loaded", "creator" as const, { isFetched: false }],
    ])("is not asked, and no answer is sent, for %s", async (_label, mode, config) => {
      useAppConfig.mockReturnValue({ setupFeatures: FEATURES, ...config });
      respond({ persona: "qa", seen: true });
      render(<Welcome mode={mode} projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
      expect(box()).toBeNull();
      fireEvent.click(screen.getByRole("radio", { name: /QA engineers/ }));
      fireEvent.click(screen.getByRole("button", { name: /Start setup|Go to dashboard|Save/ }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ persona: "qa" });
    });
  });

  describe("how did you hear about us", () => {
    afterEach(() => window.history.pushState({}, "", "/"));
    beforeAll(() => {
      // Radix Select needs these in jsdom.
      Element.prototype.hasPointerCapture = Element.prototype.hasPointerCapture || (() => false);
      Element.prototype.scrollIntoView = Element.prototype.scrollIntoView || (() => {});
    });

    it("is optional: skipping without an answer sends no answer", async () => {
      respond({ persona: null, seen: true });
      const { Wrapper } = createWrapper();
      render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: Wrapper });
      expect(screen.getByLabelText(/How did you hear about us/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(fetchMock.mock.calls[0][0]).toBe("/api/me/preferences");
    });

    it("is not asked when changing the focus later", () => {
      const { Wrapper } = createWrapper();
      render(<Welcome mode="change" projectName="Web App" onDone={jest.fn()} />, { wrapper: Wrapper });
      expect(screen.queryByLabelText(/How did you hear about us/)).toBeNull();
    });

    it("sends the campaign tags from the page query once, and never on self-hosted", async () => {
      respond({ ok: true });
      window.history.pushState({}, "", "/setup?utm_source=x&utm_medium=social&ref=t.co");
      const { Wrapper } = createWrapper();
      // Until the app config has loaded, a self-hosted install cannot be told apart: nothing is sent.
      useAppConfig.mockReturnValue({ setupFeatures: FEATURES, isFetched: false });
      const { rerender, unmount } = render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: Wrapper });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.queryByLabelText(/How did you hear about us/)).toBeNull();
      useAppConfig.mockReturnValue({ setupFeatures: FEATURES, isFetched: true });
      rerender(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(fetchMock.mock.calls[0][0]).toBe("/api/me/heard-about");
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ attribution: { source: "x", medium: "social", referrerHost: "t.co" } });
      // The effect runs again for a new mode; only the ref stops a second send.
      rerender(<Welcome mode="member" projectName="Web App" onDone={jest.fn()} />);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      unmount();
      window.history.pushState({}, "", "/setup?ref=t.co");
      fetchMock.mockClear();
      useAppConfig.mockReturnValue({ setupFeatures: FEATURES, isFetched: true });
      const referrerOnly = render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
      expect(fetchMock).not.toHaveBeenCalled(); // a referrer without a utm_source is not a campaign
      referrerOnly.unmount();
      fetchMock.mockClear();
      useAppConfig.mockReturnValue({ setupFeatures: FEATURES, isSelfHosted: true, isFetched: true });
      render(<Welcome mode="creator" projectName="Web App" onDone={jest.fn()} />, { wrapper: createWrapper().Wrapper });
      expect(screen.queryByLabelText(/How did you hear about us/)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("saves the chosen answer after the persona", async () => {
      respond({ persona: null, seen: true });
      const onDone = jest.fn();
      const { Wrapper } = createWrapper();
      render(<Welcome mode="creator" projectName="Web App" onDone={onDone} />, { wrapper: Wrapper });
      fireEvent.keyDown(screen.getByTestId("heard-about"), { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("option", { name: "Hacker News" }));
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const answer = fetchMock.mock.calls.find((call) => call[0] === "/api/me/heard-about");
      expect(JSON.parse(answer[1].body)).toEqual({ heardAbout: "hacker_news" });
    });
  });
});
