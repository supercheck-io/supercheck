import React, { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: () => ({}) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { userRole: "project_admin" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxJobNotificationChannels: 5, maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/components/alerts/notification-provider-form", () => ({ NotificationProviderForm: () => null }));

import type { AlertConfig } from "@/db/schema";
import { AlertSettings } from "./alert-settings";

const value = { enabled: true, notificationProviders: [], alertOnFailure: true, alertOnRecovery: true, failureThreshold: 2, recoveryThreshold: 1 } as AlertConfig;
type Props = Partial<React.ComponentProps<typeof AlertSettings>>;

let saved: AlertConfig | undefined;
function Harness(props: Props) {
  const [config, setConfig] = useState(value);
  return <AlertSettings {...props} value={config} onChange={(next) => { saved = next; setConfig(next); }} />;
}

beforeAll(() => {
  // Radix Select needs pointer-capture and scroll APIs jsdom lacks.
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
  saved = undefined;
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => [{ id: "c1", name: "Team mail", type: "email", config: {}, isEnabled: true }] }) as never;
});

const click = (label: string | RegExp) => fireEvent.click(screen.getByLabelText(label));
const pick = (label: string, option: string) => {
  fireEvent.keyDown(screen.getByLabelText(label), { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name: option }));
};
const shared = () => {
  click("Team mail");
  pick("Severity", "SEV3");
  click(/Resolve automatically on recovery/);
  fireEvent.change(screen.getByLabelText("Runbook link"), { target: { value: "https://wiki.example.com/shop" } });
};
const thresholds = () => {
  pick("Failure Threshold", "4 failures");
  pick("Recovery Threshold", "3 successes");
};

// The saved settings are written out, so a moved control cannot change what is saved.
it.each<[string, Props, () => void, string]>([
  ["a website", { monitorType: "website", sslCheckEnabled: true }, () => { shared(); thresholds(); click("Alert on recovery"); click("Location silent"); },
    `{"enabled":true,"notificationProviders":["c1"],"alertOnFailure":true,"alertOnRecovery":false,"alertOnSslExpiration":true,"alertOnSuccess":false,"alertOnTimeout":false,"failureThreshold":4,"recoveryThreshold":3,"customMessage":"","incidentSeverity":"sev3","autoResolveIncident":false,"runbookUrl":"https://wiki.example.com/shop","warnings":{"location_stale":false}}`],
  ["a heartbeat", { monitorType: "heartbeat" }, () => { shared(); click("Ping is late"); },
    `{"enabled":true,"notificationProviders":["c1"],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"alertOnSuccess":false,"alertOnTimeout":false,"failureThreshold":2,"recoveryThreshold":1,"customMessage":"","incidentSeverity":"sev3","autoResolveIncident":false,"runbookUrl":"https://wiki.example.com/shop","warnings":{"heartbeat_late":true}}`],
  ["a job", { context: "job" }, () => { shared(); thresholds(); click(/Job success/); click("Job timeouts"); },
    `{"enabled":true,"notificationProviders":["c1"],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"alertOnSuccess":false,"alertOnTimeout":true,"failureThreshold":4,"recoveryThreshold":3,"customMessage":"","incidentSeverity":"sev3","autoResolveIncident":false,"runbookUrl":"https://wiki.example.com/shop"}`],
  ["a monitor with alerts off", { monitorType: "http_request" }, () => { shared(); click("Enable Alerts"); click("Open an incident when this alerts"); },
    `{"enabled":false,"notificationProviders":["c1"],"alertOnFailure":true,"alertOnRecovery":true,"alertOnSslExpiration":false,"alertOnSuccess":false,"alertOnTimeout":false,"failureThreshold":2,"recoveryThreshold":1,"customMessage":"","incidentSeverity":"sev3","autoResolveIncident":false,"runbookUrl":"https://wiki.example.com/shop","incidentEnabled":true}`],
])("saves the same settings for the same answers for %s", async (_name, props, answer, expected) => {
  render(<Harness {...props} />);
  await act(async () => {});
  const advanced = screen.queryByRole("button", { name: /^Advanced/, expanded: false });
  if (advanced) fireEvent.click(advanced);
  answer();
  expect(JSON.stringify(saved)).toBe(expected);
});
