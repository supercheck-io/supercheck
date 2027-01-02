import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import catalog from "@/lib/billing/plan-catalog.json";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("./monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), back: jest.fn() }), useSearchParams: () => new URLSearchParams() }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
let mockRole = "project_editor";
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: mockRole } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));

import { MonitorForm } from "./monitor-form";

const onSave = jest.fn();
const onCreate = jest.fn();
const onChangeAlerts = jest.fn();
const form = (props: Partial<React.ComponentProps<typeof MonitorForm>> = {}) =>
  render(<MonitorForm hideAlerts monitorType="http_request" onSave={onSave} onCreate={onCreate} onChangeAlerts={onChangeAlerts} whenItFails={(change) => change} {...props} />);
const openAdvanced = () => {
  const closed = screen.queryByRole("button", { name: /^Advanced/, expanded: false });
  if (closed) fireEvent.click(closed);
};
const fill = () => {
  openAdvanced();
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "API" } });
  fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://example.com" } });
};
const create = () => screen.getByRole("button", { name: "Create monitor" });

beforeEach(() => { jest.clearAllMocks(); mockRole = "project_editor"; });

it("creates from the first step with a 5-minute check", async () => {
  form();
  fill();
  fireEvent.click(create());
  await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  expect(onCreate.mock.calls[0][0].apiData).toMatchObject({ name: "API", type: "http_request", frequencyMinutes: 5 });
  expect(onSave).not.toHaveBeenCalled();
});

it("keeps 30 minutes for a synthetic monitor", () => {
  form({ monitorType: "synthetic_test" });
  expect(screen.getByRole("combobox", { name: /Interval/i })).toHaveTextContent("30 minutes");
});

it("starts at an interval every plan allows", () => {
  const found: number[] = [];
  JSON.stringify(catalog, (key, value) => { if (key === "minCheckIntervalMinutes" && typeof value === "number") found.push(value); return value; });
  expect(found.length).toBeGreaterThan(2);
  expect(Math.max(...found)).toBeLessThanOrEqual(5);
});

it("goes to the next step for the Enter key and Next, also after a Create that was stopped by an error", async () => {
  const { container } = form();
  fireEvent.click(create());
  expect(await screen.findByText(/Target is required/)).toBeInTheDocument();
  expect(onCreate).not.toHaveBeenCalled();
  fill();
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  expect(onCreate).not.toHaveBeenCalled();
});

it("opens the alerts with what was typed when the form is not finished, and with the payload when it is", async () => {
  form();
  openAdvanced();
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Half" } });
  fireEvent.click(screen.getByRole("button", { name: "Change what happens when it fails" }));
  await waitFor(() => expect(onChangeAlerts).toHaveBeenCalledTimes(1));
  expect(onChangeAlerts.mock.calls[0][0]).toEqual({ formData: expect.objectContaining({ name: "Half" }) });
  fill();
  fireEvent.click(screen.getByRole("button", { name: "Change what happens when it fails" }));
  await waitFor(() => expect(onChangeAlerts).toHaveBeenCalledTimes(2));
  expect(onChangeAlerts.mock.calls[1][0].apiData).toMatchObject({ name: "API" });
});

it("cannot create while saving, before the settings are known, or without permission", () => {
  const { rerender } = form({ createDisabled: true });
  expect(create()).toBeDisabled();
  rerender(<MonitorForm hideAlerts monitorType="http_request" onSave={onSave} onCreate={onCreate} creating />);
  expect(screen.getByRole("button", { name: "Creating..." })).toBeDisabled();
  expect(screen.getByRole("button", { name: /Next/ })).toBeDisabled();
  mockRole = "project_viewer";
  rerender(<MonitorForm hideAlerts monitorType="http_request" onSave={onSave} onCreate={onCreate} />);
  expect(create()).toBeDisabled();
});

it("shows the status code field only for Specific Code, and keeps a saved code visible and editable", () => {
  const code = () => screen.queryByPlaceholderText("e.g., 200, 404, 500-599");
  const { unmount } = form({ monitorType: "website" });
  openAdvanced();
  expect(code()).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Website address" })).toBeInTheDocument();
  unmount();
  form({ monitorType: "website", initialData: { name: "Shop", type: "website", target: "https://example.com", httpConfig_expectedStatusCodes: "404" } as unknown as React.ComponentProps<typeof MonitorForm>["initialData"] });
  // Typing on past a range that is also a preset must not take the field away.
  fireEvent.change(code()!, { target: { value: "200-299" } });
  fireEvent.change(code()!, { target: { value: "200-299,404" } });
  expect(code()).toHaveValue("200-299,404");
  // Cleared stays cleared, so a new code is not typed onto a default.
  fireEvent.change(code()!, { target: { value: "" } });
  expect(code()).toHaveValue("");
  fireEvent.change(code()!, { target: { value: "404" } });
  expect(code()).toHaveValue("404");
});

it("hands over what was typed when the page is reloaded, and nothing from an untouched form", () => {
  const onKeep = jest.fn();
  form({ onKeep });
  fireEvent(window, new Event("pagehide"));
  expect(onKeep).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://half" } });
  fireEvent(window, new Event("pagehide"));
  expect(onKeep).toHaveBeenCalledWith(expect.objectContaining({ target: "https://half" }));
});
