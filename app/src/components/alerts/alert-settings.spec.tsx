import React from "react";
import { act, render, screen, fireEvent } from "@testing-library/react";

let mockRole = "project_admin";
type Answer = { data?: { who: unknown }; isError?: boolean };
let mockWho: Record<string, Answer> = {};
const mockAsked = jest.fn();
jest.mock("@/hooks/use-on-call", () => ({
  useWhoIsPaged: (severity: string | undefined, source: unknown) => {
    if (severity) mockAsked(severity, source);
    return (severity && mockWho[severity]) || { isError: false };
  },
}));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { userRole: mockRole } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxJobNotificationChannels: 5, maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/components/ui/info-popover", () => ({ InfoPopover: ({ label, description }: { label: string; description?: string }) => <button aria-label={label} title={description} type="button" /> }));
jest.mock("@/components/alerts/notification-provider-form", () => ({ NotificationProviderForm: () => null }));
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

import { AlertSettings } from "./alert-settings";
import { incidentTriggers } from "./paging-line";

const base = {
  enabled: true,
  notificationProviders: ["p1"],
  alertOnFailure: true,
  alertOnRecovery: true,
  failureThreshold: 1,
  recoveryThreshold: 1,
};

const advanced = () => screen.getByTestId("alert-advanced-toggle");
const openAdvanced = () => {
  if (advanced().getAttribute("aria-expanded") === "false") fireEvent.click(advanced());
};

beforeEach(() => {
  mockRole = "project_admin";
  mockWho = {};
  mockAsked.mockClear();
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => [] }) as never;
});

describe("AlertSettings incidents block", () => {
  it("defaults incidents and auto-resolve to on", () => {
    render(<AlertSettings value={base} />);
    expect(screen.getByLabelText("Open an incident when this alerts")).toBeChecked();
    expect(screen.getByLabelText(/Resolve automatically on recovery/)).toBeChecked();
    expect(screen.getByLabelText("About incidents")).toBeInTheDocument();
  });

  it("emits incidentEnabled=false when switched off and hides the other options", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={base} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText("Open an incident when this alerts"));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ incidentEnabled: false }));
  });

  it("emits autoResolveIncident=false", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={base} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText(/Resolve automatically on recovery/));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ autoResolveIncident: false }));
  });

  it("lets auto-resolve be turned off while recovery alerts are off, since the incident resolves without them", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={{ ...base, alertOnRecovery: false }} onChange={onChange} />);
    const autoResolve = screen.getByLabelText(/Resolve automatically on recovery/);
    expect(autoResolve).toBeChecked();
    fireEvent.click(autoResolve);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ autoResolveIncident: false }));
  });

  it("takes a runbook link and says why an address is refused", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={base} onChange={onChange} />);
    const field = screen.getByLabelText("Runbook link");
    fireEvent.change(field, { target: { value: "http://wiki.example.com" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ runbookUrl: "http://wiki.example.com" }));
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/must be an https/)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "https://wiki.example.com" } });
    expect(field).toHaveAttribute("aria-invalid", "false");
  });

  it("shows a stored severity", () => {
    render(<AlertSettings value={{ ...base, incidentSeverity: "sev1" }} />);
    expect(screen.getByLabelText("Severity")).toHaveTextContent("SEV1");
  });
});

describe("AlertSettings incidents block (extended)", () => {
  beforeAll(() => {
    // Radix Select needs pointer-capture and scroll APIs jsdom lacks.
    Element.prototype.hasPointerCapture = Element.prototype.hasPointerCapture ?? (() => false);
    Element.prototype.setPointerCapture = Element.prototype.setPointerCapture ?? (() => {});
    Element.prototype.releasePointerCapture = Element.prototype.releasePointerCapture ?? (() => {});
    Element.prototype.scrollIntoView = Element.prototype.scrollIntoView ?? (() => {});
  });

  it("hides severity and auto-resolve when incidents are off", () => {
    render(<AlertSettings value={{ ...base, incidentEnabled: false }} />);
    openAdvanced();
    expect(screen.getByLabelText("Open an incident when this alerts")).not.toBeChecked();
    expect(screen.queryByLabelText("Severity")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Resolve automatically on recovery/)).not.toBeInTheDocument();
  });

  it("changes incidentSeverity from the select and clears it for Auto", () => {
    const onChange = jest.fn();
    const view = render(<AlertSettings value={base} onChange={onChange} />);
    expect(screen.getByLabelText("Severity")).toHaveTextContent("Auto");
    fireEvent.keyDown(screen.getByLabelText("Severity"), { key: "Enter" });
    fireEvent.click(screen.getByRole("option", { name: "SEV2" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ incidentSeverity: "sev2" }));
    view.unmount();

    const again = jest.fn();
    render(<AlertSettings value={{ ...base, incidentSeverity: "sev1" }} onChange={again} />);
    fireEvent.keyDown(screen.getByLabelText("Severity"), { key: "Enter" });
    fireEvent.click(screen.getByRole("option", { name: "Auto (SEV2)" }));
    expect(again).toHaveBeenCalledWith(expect.objectContaining({ incidentSeverity: undefined }));
  });

  it("job mode honours a stored alertOnSuccess=false and lets it be unchecked", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={{ ...base, alertOnSuccess: false, alertOnRecovery: false }} context="job" onChange={onChange} />);
    expect(screen.getByLabelText(/Job success/)).not.toBeChecked();
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ alertOnSuccess: true }));
    expect(screen.getByLabelText(/Resolve automatically on recovery/)).toBeChecked();
  });

  it("job mode defaults success alerts on for a new job", () => {
    render(<AlertSettings value={base} context="job" />);
    expect(screen.getByLabelText(/Job success/)).toBeChecked();
  });

  it("keeps the other config keys intact when toggling", () => {
    const onChange = jest.fn();
    const value = { ...base, incidentSeverity: "sev3" as const, autoResolveIncident: true, failureThreshold: 4 };
    const view = render(<AlertSettings value={value} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText("Open an incident when this alerts"));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ ...value, incidentEnabled: false }));
    view.unmount();
    render(<AlertSettings value={value} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText(/Resolve automatically on recovery/));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ ...value, autoResolveIncident: false }));
  });
});

describe("AlertSettings job incident toggle", () => {
  const toggle = () => screen.queryByLabelText("Open an incident when this alerts");

  it("requires a channel only when the selected alerts cannot open incidents", () => {
    const value = { ...base, notificationProviders: [], alertOnFailure: false, alertOnTimeout: true };
    render(<AlertSettings value={value} context="job" />);
    expect(screen.queryByText(/Select a notification channel or/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Open an incident when this alerts"));
    expect(screen.getByText(/Select a notification channel or/)).toBeInTheDocument();
  });

  it("hides the toggle for a job with no failure or timeout alert", () => {
    render(<AlertSettings value={{ ...base, alertOnFailure: false, alertOnTimeout: false }} context="job" />);
    expect(toggle()).not.toBeInTheDocument();
    expect(screen.queryByTestId("alert-incident-settings")).not.toBeInTheDocument();
  });

  it("shows the toggle for a job with a failure or a timeout alert", () => {
    const view = render(<AlertSettings value={base} context="job" />);
    expect(toggle()).toBeInTheDocument();
    view.unmount();
    render(<AlertSettings value={{ ...base, alertOnFailure: false, alertOnTimeout: true }} context="job" />);
    expect(toggle()).toBeInTheDocument();
  });

  it("restores the toggle as it was when a failure alert is turned back on", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={base} context="job" onChange={onChange} />);
    fireEvent.click(screen.getByLabelText(/Job failures/));
    expect(toggle()).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/Job failures/));
    expect(toggle()).toBeChecked();
    expect(onChange).toHaveBeenLastCalledWith(expect.not.objectContaining({ incidentEnabled: false }));
  });

  it("keeps the toggle for a monitor without a failure alert", () => {
    render(<AlertSettings value={{ ...base, alertOnFailure: false }} context="monitor" />);
    expect(toggle()).toBeInTheDocument();
  });
});

describe("AlertSettings paging-only hint", () => {
  const providers = (rows: unknown[]) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => rows }) as never;
  };

  it("warns when every chosen channel is a paging service", async () => {
    providers([{ id: "p1", name: "PD", type: "webhook", config: { preset: "pagerduty" } }]);
    render(<AlertSettings value={base} />);
    expect(await screen.findByTestId("paging-only-hint")).toHaveTextContent("Add an email or chat channel");
  });

  it("stays quiet when a chat channel is also chosen", async () => {
    providers([
      { id: "p1", name: "PD", type: "webhook", config: { preset: "pagerduty" } },
      { id: "p2", name: "Ops", type: "slack", config: {} },
    ]);
    render(<AlertSettings value={{ ...base, notificationProviders: ["p1", "p2"] }} />);
    await screen.findByText("slack");
    expect(screen.queryByTestId("paging-only-hint")).toBeNull();
  });
});

describe("AlertSettings channel checkbox (SC-407)", () => {
  const onlyProvider = () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => [{ id: "p1", name: "Email", type: "email", config: {} }],
    }) as never;
  };

  it("selects and unselects a channel from its own checkbox", async () => {
    const onChange = jest.fn();
    onlyProvider();
    render(<AlertSettings value={{ ...base, notificationProviders: [] }} onChange={onChange} />);
    const checkbox = await screen.findByRole("checkbox", { name: "Email" });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ notificationProviders: ["p1"] }));
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ notificationProviders: [] }));
    expect(checkbox).not.toBeChecked();
  });

  it("still toggles once from the row", async () => {
    const onChange = jest.fn();
    onlyProvider();
    render(<AlertSettings value={{ ...base, notificationProviders: [] }} onChange={onChange} />);
    fireEvent.click(await screen.findByText("Email"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ notificationProviders: ["p1"] }));
  });
});

describe("AlertSettings SSL expiration alerts", () => {
  it("shows the always-on SSL alert as checked and disabled while SSL checks are on", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={base} monitorType="website" sslCheckEnabled onChange={onChange} />);
    const checkbox = screen.getByRole("checkbox", { name: "Alert on SSL certificate expiration" });
    expect(checkbox).toBeChecked();
    expect(checkbox).toBeDisabled();
    expect(screen.getByText("Always on while SSL checks are on.")).toBeInTheDocument();
    fireEvent.click(checkbox);
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ alertOnSslExpiration: false }));
  });

  it("saves a stored false as true on mount, since the box cannot be changed", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={{ ...base, alertOnSslExpiration: false }} monitorType="website" sslCheckEnabled onChange={onChange} />);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ alertOnSslExpiration: true }));
  });

  it("leaves a stored false alone on monitors that are not websites", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={{ ...base, alertOnSslExpiration: false }} monitorType="http_request" sslCheckEnabled onChange={onChange} />);
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ alertOnSslExpiration: true }));
  });
});

describe("AlertSettings warnings group (B24)", () => {
  it("lists the heartbeat warning kinds with the caption and help text", () => {
    render(<AlertSettings value={base} monitorType="heartbeat" />);
    openAdvanced();
    const group = screen.getByTestId("alert-warnings-group");
    expect(group).toHaveTextContent("Warnings notify your channels. They never open an incident.");
    expect(screen.getByLabelText("Ping is late")).not.toBeChecked();
    expect(screen.getByRole("link", { name: "About warnings" })).toHaveAttribute(
      "href",
      "https://supercheck.io/docs/app/communicate/alerts#warnings",
    );
    expect(screen.getByLabelText("Ping is late")).toHaveAccessibleDescription(
      "Notify when a ping has not arrived on time but the grace period has not ended.",
    );
  });

  it("is hidden for monitor types without warning kinds and for jobs", () => {
    const { rerender } = render(<AlertSettings value={base} context="job" monitorType="http_request" />);
    openAdvanced();
    expect(screen.queryByTestId("alert-warnings-group")).toBeNull();
    rerender(<AlertSettings value={base} context="job" monitorType="heartbeat" />);
    expect(screen.queryByTestId("alert-warnings-group")).toBeNull();
  });

  it("lists the MCP warnings on by default, and the AI endpoint warnings only for the preset", () => {
    const { rerender } = render(<AlertSettings value={base} monitorType="mcp_server" />);
    expect(screen.getByLabelText("Tools changed")).toBeChecked();
    expect(screen.getByLabelText("MCP slow")).toBeChecked();
    expect(screen.queryByLabelText("Model changed")).toBeNull();
    rerender(<AlertSettings value={{ ...base, warnings: { mcp_tools_changed: false } }} monitorType="mcp_server" />);
    expect(screen.getByLabelText("Tools changed")).not.toBeChecked();
    rerender(<AlertSettings value={base} monitorType="http_request" aiEndpoint />);
    for (const label of ["Slow first token", "Model changed", "Tokens high"]) expect(screen.getByLabelText(label)).toBeChecked();
    expect(screen.queryByLabelText("Tools changed")).toBeNull();
  });

  it("lists the agent warning only for a synthetic monitor on an agent test", () => {
    const { rerender } = render(<AlertSettings value={base} monitorType="synthetic_test" />);
    openAdvanced();
    expect(screen.queryByTestId("alert-warning-agent_run_failed")).toBeNull();
    rerender(<AlertSettings value={base} monitorType="synthetic_test" agentTest />);
    expect(screen.getByTestId("alert-warning-agent_run_failed")).toBeChecked();
  });

  it("emits the toggled warning and keeps the other alert settings", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={base} monitorType="heartbeat" onChange={onChange} />);
    openAdvanced();
    fireEvent.click(screen.getByLabelText("Ping is late"));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ warnings: { heartbeat_late: true }, notificationProviders: ["p1"] }),
    );
  });

  it("shows a stored warning as checked and turns it off again", () => {
    const onChange = jest.fn();
    render(<AlertSettings value={{ ...base, warnings: { heartbeat_late: true } }} monitorType="heartbeat" onChange={onChange} />);
    expect(screen.getByLabelText("Ping is late")).toBeChecked();
    fireEvent.click(screen.getByLabelText("Ping is late"));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ warnings: { heartbeat_late: false } }));
  });

  it("hides thresholds for heartbeat (one missed run is one failure) and names the failure alert", () => {
    render(<AlertSettings value={base} monitorType="heartbeat" />);
    openAdvanced();
    expect(screen.queryByText("Failure Threshold")).toBeNull();
    expect(screen.getByLabelText("Alert when a run is missed or fails")).toBeChecked();
  });

  it("keeps thresholds for other monitors", () => {
    render(<AlertSettings value={base} monitorType="website" />);
    expect(screen.getByText("Failure Threshold")).toBeInTheDocument();
    expect(screen.getByLabelText("Alert on failure")).toBeInTheDocument();
  });

  it("counts an enabled warning as an alert type, only for a type that has it", () => {
    const warningOnly = { ...base, alertOnFailure: false, alertOnRecovery: false, warnings: { heartbeat_late: true } };
    const { rerender } = render(<AlertSettings value={warningOnly} monitorType="heartbeat" />);
    expect(screen.queryByText("At least one alert type must be selected when alerts are enabled")).toBeNull();
    rerender(<AlertSettings value={{ ...warningOnly, warnings: { heartbeat_late: false } }} monitorType="heartbeat" />);
    expect(screen.getByText("At least one alert type must be selected when alerts are enabled")).toBeInTheDocument();
    rerender(<AlertSettings value={warningOnly} monitorType="http_request" />);
    expect(screen.getByText("At least one alert type must be selected when alerts are enabled")).toBeInTheDocument();
  });
});

describe("AlertSettings paging line", () => {
  const policy = { id: "e1", name: "Payments" };
  const pages = (target: string): Answer => ({ data: { who: { paged: true, policy, target } } });
  const no = (reason: string): Answer => ({ data: { who: { paged: false, reason, policy } } });
  const line = () => screen.getByTestId("paging-line");
  const on = { id: "p1", name: "Ops", type: "slack", config: {}, isEnabled: true };
  const channels = (...rows: unknown[]) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => rows }) as never;
  };
  const show = async (ui: React.ReactElement) => {
    const view = render(ui);
    await act(async () => {});
    return view;
  };
  beforeEach(() => channels(on));

  it("names who is paged first and links to the policy, for the severity Auto gives", async () => {
    mockWho = { sev2: pages("Primary on-call") };
    await show(<AlertSettings value={base} sourceId="m1" />);
    expect(line()).toHaveTextContent(/^Pages: Primary on-call\.$/);
    expect(screen.getByRole("link", { name: "Primary on-call" })).toHaveAttribute("href", "/on-call?tab=policies");
    // The server finds the service's own policy from the saved monitor.
    expect(mockAsked).toHaveBeenLastCalledWith("sev2", { monitorId: "m1" });
  });

  it("asks for the chosen severity and says when it pages nobody", async () => {
    mockWho = { sev2: pages("Primary on-call"), sev3: no("severity_not_paged") };
    await show(<AlertSettings value={{ ...base, incidentSeverity: "sev3" }} />);
    expect(line()).toHaveTextContent("SEV3 incidents don't page anyone.");
    expect(line()).not.toHaveTextContent("Pages:");
  });

  it("says that nobody is paged without a policy, with a link only for people who can add one", async () => {
    mockWho = { sev2: no("no_policy") };
    const view = await show(<AlertSettings value={base} />);
    expect(line()).toHaveTextContent("Nobody will be paged. No escalation policy covers this monitor.");
    expect(screen.getByRole("link", { name: "Set up on-call" })).toBeInTheDocument();
    view.unmount();
    mockRole = "project_editor";
    await show(<AlertSettings value={base} />);
    expect(line()).toHaveTextContent("Nobody will be paged.");
    expect(screen.queryByRole("link", { name: "Set up on-call" })).toBeNull();
  });

  it("says that the plan has no on-call, without offering to set it up", async () => {
    mockWho = { sev2: no("not_in_plan") };
    await show(<AlertSettings value={base} />);
    expect(line()).toHaveTextContent(/^Nobody will be paged\. On-call is not in your plan\.$/);
    expect(screen.queryByRole("link", { name: "Set up on-call" })).toBeNull();
  });

  it("says that a policy reaches nobody", async () => {
    mockWho = { sev2: no("nobody_reachable") };
    await show(<AlertSettings value={base} />);
    expect(line()).toHaveTextContent("No step of Payments reaches anyone, so only project admins are told.");
  });

  it("says that nobody is paged without an incident, and asks nothing", async () => {
    mockWho = { sev2: pages("Primary on-call") };
    await show(<AlertSettings value={{ ...base, incidentEnabled: false }} />);
    expect(line()).toHaveTextContent("Nobody is paged without an incident.");
    expect(mockAsked).not.toHaveBeenCalled();
  });

  it("says that nobody is paged while no alert opens an incident, whatever severity is chosen", async () => {
    mockWho = { sev1: pages("Primary on-call"), sev2: pages("Primary on-call") };
    await show(<AlertSettings value={{ ...base, alertOnFailure: false, incidentSeverity: "sev1" }} />);
    expect(line()).toHaveTextContent("Nobody is paged: failure alerts are off, so no incident opens.");
  });

  it("claims nothing while it loads or after an error", async () => {
    const view = await show(<AlertSettings value={base} />);
    expect(line()).toHaveTextContent("Checking who would be paged...");
    view.unmount();
    // The last answer may still be there; it may be about another project.
    mockWho = { sev2: { ...pages("Primary on-call"), isError: true } };
    await show(<AlertSettings value={base} />);
    expect(line()).toHaveTextContent("Could not check who would be paged.");
    expect(line()).not.toHaveTextContent("Primary on-call");
  });

  it("claims nothing for a job with alerts off, which opens no incident", async () => {
    await show(<AlertSettings value={{ ...base, enabled: false }} context="job" />);
    expect(screen.queryByTestId("paging-line")).toBeNull();
    expect(mockAsked).not.toHaveBeenCalled();
  });

  it("counts an SSL certificate only while its alert is on and a channel gets it", () => {
    const config = { ...base, alertOnFailure: false, alertOnSslExpiration: true };
    const open = (over: object, rows: Parameters<typeof incidentTriggers>[3]) =>
      incidentTriggers({ ...config, ...over }, "monitor", true, rows).filter(({ blocked }) => !blocked).map(({ type }) => type);
    expect(open({}, [{ isEnabled: true }])).toEqual(["ssl_expiring"]);
    expect(open({ alertOnSslExpiration: false }, [{ isEnabled: true }])).toEqual([]);
    expect(open({}, [])).toEqual([]);
    expect(open({}, [{ isEnabled: false }])).toEqual([]);
    expect(open({}, [{ isEnabled: true, configUnavailable: true }])).toEqual([]);
  });

  it("pages for a job without a working channel, but not when one cannot be read", async () => {
    mockWho = { sev2: pages("Primary on-call") };
    const none = await show(<AlertSettings value={{ ...base, notificationProviders: [] }} context="job" />);
    expect(line()).toHaveTextContent(/^Pages: Primary on-call\.$/);
    none.unmount();
    channels({ ...on, isEnabled: false });
    const off = await show(<AlertSettings value={base} context="job" />);
    expect(line()).toHaveTextContent(/^Pages: Primary on-call\.$/);
    off.unmount();
    mockAsked.mockClear();
    channels(on, { ...on, id: "p2", configUnavailable: true });
    await show(<AlertSettings value={{ ...base, notificationProviders: ["p1", "p2"] }} context="job" />);
    expect(line()).toHaveTextContent("Nobody is paged: a selected channel cannot be read, so no incident opens. Remove it, or save it again.");
    expect(mockAsked).not.toHaveBeenCalled();
  });

  it("says that a website with only SSL alerts pages nobody while its channel is off", async () => {
    mockWho = { sev3: pages("Primary on-call") };
    channels({ ...on, isEnabled: false });
    await show(<AlertSettings value={{ ...base, alertOnFailure: false }} monitorType="website" sslCheckEnabled />);
    expect(line()).toHaveTextContent("Nobody is paged: every selected channel is switched off, and an SSL certificate alert opens no incident without one.");
    expect(mockAsked).not.toHaveBeenCalled();
  });

  it("still pages for monitor failures without a channel, and says that SSL alerts do not", async () => {
    mockWho = { sev2: pages("Primary on-call"), sev3: pages("Primary on-call") };
    channels({ ...on, isEnabled: false });
    await show(<AlertSettings value={base} monitorType="website" sslCheckEnabled />);
    expect(line()).toHaveTextContent(/^Pages: Primary on-call\. An SSL certificate alert opens no incident without a working channel\.$/);
  });

  it("claims nothing when the channels could not be loaded", async () => {
    mockWho = { sev2: pages("Primary on-call") };
    global.fetch = jest.fn().mockResolvedValue({ ok: false }) as never;
    await show(<AlertSettings value={base} context="job" />);
    expect(line()).toHaveTextContent("Could not check who would be paged.");
  });

  it("answers for both levels of a job on Auto", async () => {
    const job = { ...base, alertOnTimeout: true };
    mockWho = { sev1: pages("Primary on-call"), sev2: pages("Primary on-call") };
    const view = await show(<AlertSettings value={job} context="job" sourceId="j1" />);
    expect(line()).toHaveTextContent(/^Pages: Primary on-call\.$/);
    expect(mockAsked).toHaveBeenCalledWith("sev1", { jobId: "j1" });
    view.unmount();
    mockWho = { sev1: pages("Primary on-call"), sev2: no("severity_not_paged") };
    const mixed = await show(<AlertSettings value={job} context="job" />);
    expect(line()).toHaveTextContent("Pages: Primary on-call for SEV1. SEV2 incidents don't page anyone.");
    mixed.unmount();
    mockWho = { sev1: no("severity_not_paged"), sev2: no("severity_not_paged") };
    await show(<AlertSettings value={job} context="job" />);
    expect(line()).toHaveTextContent("SEV1 and SEV2 incidents don't page anyone.");
  });

  it("keeps apart what each severity of a job does", async () => {
    mockWho = { sev1: no("nobody_reachable"), sev2: no("severity_not_paged") };
    await show(<AlertSettings value={{ ...base, alertOnTimeout: true }} context="job" />);
    expect(line()).toHaveTextContent("No step of Payments reaches anyone for SEV1, so only project admins are told. Edit the policy SEV2 incidents don't page anyone. Change severities");
  });
});

describe("AlertSettings Auto severity", () => {
  it.each([
    ["a monitor", { value: base }, "Auto (SEV2)", "SEV2 for failures."],
    ["a monitor with alerts off", { value: { ...base, enabled: false, alertOnFailure: false, incidentEnabled: true } }, "Auto (SEV2)", "SEV2 for failures."],
    ["a website with SSL checks", { value: base, monitorType: "website" as const, sslCheckEnabled: true }, "Auto (SEV2 or SEV3)", "SEV2 for failures and SEV3 for an SSL certificate"],
    ["a website with SSL checks but no channel", { value: { ...base, notificationProviders: [] }, monitorType: "website" as const, sslCheckEnabled: true }, "Auto (SEV2 or SEV3)", "SEV3 for an SSL certificate"],
    ["a job with both alerts", { value: { ...base, alertOnTimeout: true }, context: "job" as const }, "Auto (SEV2 or SEV1)", "SEV2 for failures and SEV1 for timeouts."],
    ["a job with timeouts only", { value: { ...base, alertOnFailure: false, alertOnTimeout: true }, context: "job" as const }, "Auto (SEV1)", "Auto uses SEV1 for timeouts."],
    ["a job with failures only", { value: base, context: "job" as const }, "Auto (SEV2)", "Auto uses SEV2 for failures, timeouts included."],
  ])("shows what it gives for %s", (_, props, label, help) => {
    render(<AlertSettings {...props} />);
    expect(screen.getByLabelText("Severity").textContent).toBe(label);
    expect(screen.getByLabelText("About incident severity").title).toContain(help);
  });
});

describe("AlertSettings texts for monitors", () => {
  it("explains the failure threshold for monitors only", () => {
    const view = render(<AlertSettings value={base} />);
    expect(screen.getByLabelText("Failure Threshold")).toHaveAccessibleDescription("2 avoids alerts for short blips, but alerts one check later than 1.");
    view.unmount();
    render(<AlertSettings value={base} context="job" />);
    expect(screen.queryByText(/avoids alerts for short blips/)).toBeNull();
  });

  it("says that incidents and paging need no channel, only where that is true", async () => {
    const view = render(<AlertSettings value={{ ...base, notificationProviders: [] }} />);
    expect(await screen.findByText(/Incidents and paging work without a channel/)).toBeInTheDocument();
    view.unmount();
    const off = render(<AlertSettings value={{ ...base, incidentEnabled: false }} />);
    expect(await screen.findByText("Create a notification channel first to receive alerts")).toBeInTheDocument();
    off.unmount();
    render(<AlertSettings value={base} context="job" />);
    expect(await screen.findByText("Create a notification channel first to receive alerts")).toBeInTheDocument();
  });
});

// [failure alerts, timeout alerts, selected channels, incident of a failed run, incident of a timed-out run]
// The worker decides this; the same table is in worker/src/execution/services/job-notification.service.spec.ts.
const JOB_INCIDENT_CONTRACT: Array<[boolean, boolean, "on" | "off" | "unreadable", string | null, string | null]> = [
  [true, true, "on", "job_failed", "job_timeout"],
  [true, false, "on", "job_failed", "job_failed"],
  [false, true, "on", null, "job_timeout"],
  [false, false, "on", null, null],
  // Without a working channel the incident opens all the same.
  [true, true, "off", "job_failed", "job_timeout"],
  [true, true, "unreadable", null, null],
];

it.each(JOB_INCIDENT_CONTRACT)("opens job incidents like the worker: failures %s, timeouts %s, channel %s", (alertOnFailure, alertOnTimeout, channel, failed, timedOut) => {
  const channels = [{ isEnabled: channel !== "off", configUnavailable: channel === "unreadable" }];
  const opens = incidentTriggers({ ...base, alertOnFailure, alertOnTimeout }, "job", false, channels).filter(({ blocked }) => !blocked);
  expect(new Set(opens.map(({ type }) => type))).toEqual(new Set([failed, timedOut].filter(Boolean)));
});

describe("AlertSettings layout", () => {
  const fresh = { ...base, failureThreshold: 2 };
  const view = (value: object = {}, props: Partial<React.ComponentProps<typeof AlertSettings>> = {}) =>
    render(<AlertSettings value={{ ...fresh, ...value }} {...props} />);
  const closed = () => expect(advanced()).toHaveAttribute("aria-expanded", "false");
  const opened = () => expect(advanced()).toHaveAttribute("aria-expanded", "true");

  it("asks who is told, if an incident opens and who is paged, and keeps the rest in one closed section", () => {
    view();
    expect(screen.getAllByRole("region").map((region) => region.querySelector("h2")?.textContent)).toEqual(["Who is told?", "Open an incident?", "Who is paged?"]);
    closed();
    for (const label of ["Alert on failure", "Runbook link", "Failure Threshold", /Resolve automatically/]) expect(screen.queryByLabelText(label)).toBeNull();
    fireEvent.click(advanced());
    for (const label of ["Alert on failure", "Runbook link", "Failure Threshold", /Resolve automatically/]) expect(screen.getByLabelText(label)).toBeInTheDocument();
    expect(screen.getAllByText("Optional")).toHaveLength(1);
  });

  it.each<[string, object, Partial<React.ComponentProps<typeof AlertSettings>>, string]>([
    ["a new monitor", {}, {}, "After 2 failures, also on recovery, automatic resolve on"],
    ["a website with SSL checks", {}, { monitorType: "website", sslCheckEnabled: true }, "After 2 failures, also on recovery, on SSL expiry, warnings on, automatic resolve on"],
    ["other thresholds", { failureThreshold: 1, recoveryThreshold: 3 }, {}, "After 1 failure, also on recovery after 3 successes, automatic resolve on"],
    ["failure alerts off", { alertOnFailure: false }, {}, "Not on failure, on recovery, automatic resolve on"],
    ["a heartbeat", { failureThreshold: 1 }, { monitorType: "heartbeat" }, "When a run is missed or fails, also on recovery, warnings off, automatic resolve on"],
    ["an MCP server with one warning off", { warnings: { mcp_slow: false } }, { monitorType: "mcp_server" }, "After 2 failures, also on recovery, some warnings on, automatic resolve on"],
    ["a job", { failureThreshold: 1, alertOnTimeout: true }, { context: "job" }, "After 1 failure, on timeout, on success, automatic resolve on"],
    ["a job without timeout alerts", { failureThreshold: 1, alertOnTimeout: false }, { context: "job" }, "After 1 failure, timeouts count as failures, on success, automatic resolve on"],
    ["a job with timeouts only", { alertOnFailure: false, alertOnTimeout: true, alertOnSuccess: false }, { context: "job" }, "Not on failure, on timeout after 2 failures, not on success, automatic resolve on"],
    ["alerts off", { enabled: false, incidentEnabled: true }, {}, "Automatic resolve on, no runbook link"],
    ["incidents off, with a runbook link", { incidentEnabled: false, runbookUrl: "https://wiki.example.com" }, {}, "After 2 failures, also on recovery, runbook link"],
  ])("says what is set for %s", (_name, value, props, text) => {
    view(value, props);
    expect(advanced()).toHaveTextContent(new RegExp(`${text}$`));
  });

  it.each<[string, object, Partial<React.ComponentProps<typeof AlertSettings>>]>([
    ["a monitor", {}, {}],
    ["an agent test", { failureThreshold: 3 }, { monitorType: "synthetic_test", agentTest: true }],
    ["a heartbeat", { failureThreshold: 1 }, { monitorType: "heartbeat" }],
    ["a job", { failureThreshold: 1, alertOnTimeout: true }, { context: "job" }],
    ["a severity, which is in view", { incidentSeverity: "sev1" }, {}],
  ])("starts closed with the defaults of %s", (_name, value, props) => {
    view(value, props);
    closed();
  });

  it.each<[string, object]>([
    ["failure threshold", { failureThreshold: 1 }],
    ["recovery threshold", { recoveryThreshold: 2 }],
    ["recovery alert", { alertOnRecovery: false }],
    ["automatic resolve", { autoResolveIncident: false }],
    ["runbook link", { runbookUrl: "https://wiki.example.com" }],
  ])("starts open with a changed %s", (_name, value) => {
    view(value);
    opened();
  });

  it("opens when no alert type is left, and stays open once that is fixed", () => {
    const { rerender } = view({ alertOnRecovery: false });
    fireEvent.click(advanced());
    closed();
    rerender(<AlertSettings value={{ ...fresh, alertOnFailure: false, alertOnRecovery: false }} />);
    opened();
    expect(screen.getByText("At least one alert type must be selected when alerts are enabled")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Alert on failure"));
    opened();
  });

  it("opens for a job without an alert type, whatever its stored recovery setting", () => {
    view({ alertOnFailure: false, alertOnTimeout: false, alertOnSuccess: false, alertOnRecovery: true }, { context: "job" });
    opened();
    expect(screen.getByText("At least one alert type must be selected when alerts are enabled")).toBeInTheDocument();
  });

  it("shows the error on the closed section instead of what is set", () => {
    view({ runbookUrl: "http://wiki.example.com" });
    opened();
    fireEvent.click(advanced());
    expect(advanced()).toHaveTextContent(/must be an https/);
  });

  it("keeps a set runbook link of a job with alerts off reachable, and shows no empty section", () => {
    const job = view({ enabled: false, runbookUrl: "https://wiki.example.com" }, { context: "job" });
    expect(screen.getByLabelText("Runbook link")).toHaveValue("https://wiki.example.com");
    job.unmount();
    view({ enabled: false }, { context: "job" });
    expect(screen.queryByTestId("alert-advanced-toggle")).toBeNull();
  });
});
