import { fireEvent, render, screen, within } from "@testing-library/react";

import type { MonitorWhenItFails as Answer } from "@/lib/monitor-when-it-fails";

let answer: { data?: Answer; isError: boolean };
let who: object;
let role = "project_editor";
const mockPaged = jest.fn((..._args: unknown[]) => ({ data: { who } }));
jest.mock("@/hooks/use-monitor-when-it-fails", () => ({ useMonitorWhenItFails: () => answer }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: (...args: unknown[]) => mockPaged(...args) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { id: "p1", userRole: role } }) }));

import { MonitorWhenItFails } from "./monitor-when-it-fails";

const channel = (name: string) => ({ id: name, name, isEnabled: true, configUnavailable: false });
const full: Answer = {
  channels: [channel("Email"), channel("#storefront-alerts")],
  services: [{ id: "s1", name: "Checkout service" }],
  statusPages: [{ id: "p1", name: "Harbor Goods status page" }],
};
const on = { enabled: true, alertOnFailure: true, incidentEnabled: true } as never;
const show = (props: Partial<Parameters<typeof MonitorWhenItFails>[0]> = {}) =>
  render(<MonitorWhenItFails monitorId="m1" alertConfig={on} mayViewIncidents mayEdit {...props} />);
/** The value next to a small label, or null without that part. */
const part = (label: string) => screen.queryByText(label)?.parentElement?.querySelector("dd")?.textContent ?? null;

beforeEach(() => {
  answer = { data: full, isError: false };
  who = { paged: true, person: "Priya Nair", target: "Primary", next: "Sam Ortiz" };
  role = "project_editor";
  mockPaged.mockClear();
});

it("says who is told, what opens, who is paged, and where the monitor is used", () => {
  show();
  expect(part("Tells")).toBe("Email and #storefront-alerts");
  expect(part("Opens")).toBe("SEV2 incident");
  expect(part("Pages")).toBe("Priya Nair, then Sam Ortiz");
  expect(mockPaged).toHaveBeenLastCalledWith("sev2", { monitorId: "m1", next: "true" });
  expect(screen.getByRole("link", { name: "Checkout service" })).toHaveAttribute("href", "/services/s1");
  expect(screen.getByRole("link", { name: "Harbor Goods status page" })).toHaveAttribute("href", "/status-pages/p1");
  expect(screen.getByRole("link", { name: "Change alert settings" })).toHaveAttribute("href", "/monitors/m1/edit?tab=alerts");
});

it("offers to turn alerts on when nobody is told", () => {
  show({ alertConfig: { enabled: false, incidentEnabled: false } as never });
  expect(part("Nobody is told")).toBe("Failure alerts are off for this monitor");
  for (const label of ["Tells", "Opens", "Pages"]) expect(part(label)).toBeNull();
  expect(part("Part of")).toBe("Checkout service");
  expect(part("Shown on")).toBe("Harbor Goods status page");
  expect(screen.getByRole("link", { name: "Turn on alerts" })).toHaveAttribute("href", "/monitors/m1/edit?tab=alerts");
});

it("says that an incident opens, and who is paged, while alerts are off", () => {
  show({ alertConfig: { enabled: false, incidentEnabled: true } as never });
  expect(part("Tells")).toBe("No channel: failure alerts are off");
  expect(part("Opens")).toBe("SEV2 incident");
  expect(part("Pages")).toBe("Priya Nair, then Sam Ortiz");
  expect(screen.getByRole("link", { name: "Turn on alerts" })).toBeInTheDocument();
});

it("leaves out who is paged when the plan has no on-call", () => {
  who = { paged: false, reason: "not_in_plan" };
  show();
  expect(part("Opens")).toBe("SEV2 incident");
  expect(part("Pages")).toBeNull();
});

it("says so without a service or a status page", () => {
  answer = { data: { ...full, services: [], statusPages: [] }, isError: false };
  show();
  expect(part("Part of")).toBe("No service");
  expect(part("Shown on")).toBe("No status page");
});

it("lists the rest behind one button when there are several", () => {
  answer = { data: { ...full, statusPages: ["A", "B", "C"].map((name) => ({ id: name, name })) }, isError: false };
  show();
  fireEvent.click(screen.getByRole("button", { name: "and 2 more" }));
  const list = within(screen.getByRole("dialog", { name: "Status pages" }));
  expect(list.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/status-pages/A", "/status-pages/B", "/status-pages/C"]);
});

it("shows a viewer the same line with the button off, and no link to set up on-call", () => {
  role = "project_viewer";
  who = { paged: false, reason: "no_policy" };
  show({ mayEdit: false });
  expect(part("Tells")).toBe("Email and #storefront-alerts");
  expect(part("Pages")).toBe("Nobody: no escalation policy");
  expect(screen.queryByRole("link", { name: /Set up on-call/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Change" })).toBeDisabled();
});

it("leaves out every part the person may not see", () => {
  answer = { data: { channels: null, services: null, statusPages: null }, isError: false };
  show({ mayViewIncidents: false });
  for (const label of ["Tells", "Opens", "Pages", "Part of", "Shown on"]) expect(part(label)).toBeNull();
  expect(screen.queryByText(/nobody|no service|no status page/i)).toBeNull();
  expect(mockPaged).toHaveBeenLastCalledWith(undefined, expect.anything());
});

it("does not ask who is paged, or keep room for it, while it loads with incidents off", () => {
  answer = { isError: false };
  show({ alertConfig: { enabled: true, alertOnFailure: true, incidentEnabled: false } as never });
  expect(part("Tells")).toBe("Checking...");
  expect(part("Pages")).toBeNull();
  expect(mockPaged).toHaveBeenLastCalledWith(undefined, expect.anything());
});

it("keeps every part in place while it loads, and says when it could not", () => {
  answer = { isError: false };
  const { rerender } = show();
  for (const label of ["Tells", "Opens", "Pages", "Part of", "Shown on"]) expect(part(label)).toBe("Checking...");
  answer = { isError: true };
  rerender(<MonitorWhenItFails monitorId="m1" alertConfig={on} mayViewIncidents mayEdit />);
  expect(part("Tells")).toMatch(/^Could not load your channels/);
  expect(part("Part of")).toBe("Could not check");
  expect(part("Shown on")).toBe("Could not check");
});
