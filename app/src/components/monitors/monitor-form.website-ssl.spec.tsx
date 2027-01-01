import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
// Like the real panel, whose expiry alert always follows SSL Check.
jest.mock("@/components/alerts/alert-settings", () => ({
  AlertSettings: ({ value, onChange, sslCheckEnabled }: { value: object; onChange: (config: object) => void; sslCheckEnabled: boolean }) => (
    <button type="button" onClick={() => onChange({ ...value, alertOnSslExpiration: sslCheckEnabled })}>Load alerts panel</button>
  ),
}));
const mockParams = new URLSearchParams("type=website");
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => mockParams,
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [], isLoading: false, error: null, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: () => ({}) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: null }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));

import { MonitorCreationWizard } from "./monitor-creation-wizard";
import { MonitorForm } from "./monitor-form";

const openAdvanced = () => fireEvent.click(screen.getByRole("button", { name: /^Advanced/, expanded: false }));

describe("website monitor SSL check while creating", () => {
  it("shows the SSL check controls before a target is entered, and turns them on for https", async () => {
    render(<MonitorCreationWizard />);
    fireEvent.click(await screen.findByRole("button", { name: /^Advanced/, expanded: false }));
    expect(await screen.findByText("SSL Check")).toBeInTheDocument();
    expect(screen.getByText("Available for https:// targets.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "SSL Check" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://example.com" } });
    expect(screen.getByRole("switch")).toBeEnabled();
  });

  it("names the status code range select", async () => {
    render(<MonitorForm hideAlerts monitorType="website" onSave={jest.fn()} />);
    openAdvanced();
    expect(await screen.findByRole("combobox", { name: "Expected status code range" })).toBeInTheDocument();
  });

  it("sends the SSL settings with the create payload", async () => {
    const onSave = jest.fn();
    render(<MonitorForm hideAlerts monitorType="website" onSave={onSave} />);
    openAdvanced();

    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "My site" } });
    fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.change(screen.getByPlaceholderText("30"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].apiData).toMatchObject({
      type: "website",
      target: "https://example.com",
      config: { enableSslCheck: true, sslDaysUntilExpirationWarning: 7 },
    });
  });

  it.each([
    ["website"],
    ["http_request"],
  ] as const)("expects a typed keyword to be present on a new %s monitor", async (monitorType) => {
    const onSave = jest.fn();
    mockParams.set("type", monitorType);
    render(<MonitorForm hideAlerts monitorType={monitorType} onSave={onSave} />);
    openAdvanced();

    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "My site" } });
    fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://example.com" } });
    expect(screen.getByRole("group", { name: "Content validation" })).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText("Keyword"), { target: { value: "Welcome" } });
    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    mockParams.set("type", "website");
    expect(onSave.mock.calls[0][0].apiData.config).toMatchObject({ keywordInBody: "Welcome", keywordInBodyShouldBePresent: true });
  });

  it("never saves the SSL check as on for an http:// target", async () => {
    const onSave = jest.fn();
    render(<MonitorForm hideAlerts monitorType="website" onSave={onSave} />);
    openAdvanced();

    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "My site" } });
    fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("switch"));
    // The switch stays on so it can be turned off, but the target is no longer https.
    fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "http://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].apiData.config.enableSslCheck).toBe(false);
  });

  it("sends the project the form opened in with the create request", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      render(<MonitorForm hideAlerts monitorType="website" />);
      openAdvanced();
      fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "My site" } });
      fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://example.com" } });
      fireEvent.click(screen.getByRole("button", { name: /next|create/i }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/monitors", expect.anything()));
      expect(fetchMock.mock.calls[0][1].headers["x-supercheck-project-id"]).toBe("p1");
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("accepts a bracketed IPv6 URL target", async () => {
    const onSave = jest.fn();
    render(<MonitorForm hideAlerts monitorType="website" onSave={onSave} />);
    openAdvanced();

    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "IPv6 site" } });
    fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "http://[2001:db8::1]:8080/health" } });
    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].apiData.target).toBe("http://[2001:db8::1]:8080/health");
  });

  it("saves once when submit is clicked twice quickly", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      render(<MonitorForm hideAlerts monitorType="website" />);
      openAdvanced();
      fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "My site" } });
      fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://example.com" } });
      const submit = screen.getByRole("button", { name: /next/i });
      fireEvent.click(submit);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      // The finished save still owns the buttons until the page navigates, so the second click is ignored.
      await waitFor(() => expect(submit).toBeDisabled());
      fireEvent.click(submit);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it.each([
    ["turns the expiry alert on with SSL Check", false, true],
    ["keeps an expiry alert that was turned off while SSL Check was already on", true, false],
  ])("%s when saved without opening Alerts", async (_name, storedSsl, expected) => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      const { container } = render(
        <MonitorForm
          editMode
          id="m1"
          monitorType="website"
          initialData={{ name: "My site", type: "website", target: "https://example.com", interval: "300", websiteConfig_enableSslCheck: storedSsl } as never}
          initialConfig={{ enableSslCheck: storedSsl }}
          alertConfig={{ enabled: true, notificationProviders: [], alertOnFailure: true, alertOnSslExpiration: false } as never}
        />,
      );
      if (storedSsl) fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Renamed" } });
      else {
        openAdvanced();
        fireEvent.click(await screen.findByRole("switch"));
      }
      fireEvent.submit(container.querySelector("form")!);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/monitors/m1", expect.anything()));
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.config.enableSslCheck).toBe(true);
      expect(body.alertConfig).toMatchObject({ enabled: true, alertOnSslExpiration: expected });
      // Auto is sent as null: an omitted severity would keep a stored one.
      expect(body.alertConfig.incidentSeverity).toBeNull();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("keeps the expiry alert when SSL Check is turned off, Alerts is opened, and SSL Check is turned on again", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      const { container } = render(
        <MonitorForm
          editMode
          id="m1"
          monitorType="website"
          initialData={{ name: "My site", type: "website", target: "https://example.com", interval: "300", websiteConfig_enableSslCheck: true } as never}
          initialConfig={{ enableSslCheck: true }}
          alertConfig={{ enabled: true, notificationProviders: [], alertOnFailure: true, alertOnSslExpiration: true } as never}
        />,
      );
      fireEvent.click(await screen.findByRole("switch"));
      fireEvent.click(screen.getByRole("button", { name: "Configure alerts" }));
      fireEvent.click(screen.getByRole("button", { name: "Load alerts panel" }));
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      fireEvent.click(await screen.findByRole("switch"));
      fireEvent.submit(container.querySelector("form")!);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/monitors/m1", expect.anything()));
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.config.enableSslCheck).toBe(true);
      expect(body.alertConfig.alertOnSslExpiration).toBe(true);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it.each([
    ["saves edits made in the form together with the alerts", true],
    ["leaves the stored settings alone when only the alerts changed", false],
  ])("%s when saved from Alerts", async (_name, editForm) => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      render(
        <MonitorForm
          editMode
          id="m1"
          monitorType="website"
          initialData={{ name: "My site", type: "website", target: "https://example.com", interval: "300", websiteConfig_enableSslCheck: false } as never}
          initialConfig={{ enableSslCheck: false }}
          alertConfig={{ enabled: true, notificationProviders: ["n1"], alertOnFailure: true, alertOnSslExpiration: true } as never}
        />,
      );
      if (editForm) {
        fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Renamed" } });
        openAdvanced();
        fireEvent.click(screen.getByRole("switch"));
      }
      fireEvent.click(await screen.findByRole("button", { name: "Configure alerts" }));
      fireEvent.click(screen.getByRole("button", { name: "Load alerts panel" }));
      fireEvent.click(screen.getByRole("button", { name: "Update monitor" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/monitors/m1", expect.anything()));
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.name).toBe(editForm ? "Renamed" : undefined);
      expect(body.config.enableSslCheck).toBe(editForm);
      expect(body.alertConfig.alertOnSslExpiration).toBe(editForm);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it.each([
    ["asks before a link drops an edit", true],
    ["lets a link leave when nothing was edited", false],
  ])("%s", async (_name, edit) => {
    render(
      <>
        <a href="/elsewhere">Elsewhere</a>
        <MonitorForm
          editMode
          id="m1"
          monitorType="website"
          initialData={{ name: "My site", type: "website", target: "https://example.com", interval: "300" } as never}
          initialConfig={{}}
        />
      </>,
    );
    const title = await screen.findByLabelText("Title");
    if (edit) fireEvent.change(title, { target: { value: "Renamed" } });
    fireEvent.click(screen.getByText("Elsewhere"));
    expect(Boolean(screen.queryByRole("alertdialog", { name: "Leave without saving?" }))).toBe(edit);
  });

  it("returns to the form when an edit made there is not valid", async () => {
    const fetchMock = jest.fn();
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      render(
        <MonitorForm
          editMode
          id="m1"
          monitorType="website"
          initialData={{ name: "My site", type: "website", target: "https://example.com", interval: "300" } as never}
          initialConfig={{}}
          alertConfig={{ enabled: true, notificationProviders: ["n1"], alertOnFailure: true } as never}
        />,
      );
      fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: "Configure alerts" }));
      fireEvent.click(screen.getByRole("button", { name: "Update monitor" }));
      expect(await screen.findByLabelText("Title")).toHaveAttribute("aria-invalid", "true");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
    }
  });
});
