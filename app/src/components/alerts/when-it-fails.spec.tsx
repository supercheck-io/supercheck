import { render, screen } from "@testing-library/react";

let who: object = { paged: true, person: "Sam", target: "Phone" };
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: () => ({ data: { who } }) }));

import { WhenItFails } from "./when-it-fails";

it("keeps every group in the list's dt and dd, with the icon inside the dt", () => {
  const { container } = render(
    <WhenItFails
      config={{ enabled: true, alertOnFailure: true, notificationProviders: [] }}
      channels={[]}
      state="ready"
    />,
  );
  const groups = Array.from(container.querySelectorAll("dl > *"));
  expect(groups.length).toBeGreaterThan(0);
  for (const group of groups) {
    const children = Array.from(group.children);
    expect(children.length).toBeGreaterThan(0);
    expect(children.every((child) => child.tagName === "DT" || child.tagName === "DD")).toBe(true);
    expect(group.querySelector("svg")?.parentElement?.tagName).toBe("DT");
  }
});

it.each([
  ["no_policy", "Set up on-call"],
  ["severity_not_paged", "Change severities"],
])("offers the fix for %s in a new tab, only to someone who may do it", (reason, name) => {
  who = { paged: false, reason };
  const line = (may: boolean) => <WhenItFails config={{ enabled: true, alertOnFailure: true, notificationProviders: [] }} channels={[]} state="ready" canConfigureOnCall={may} />;
  const { rerender } = render(line(true));
  expect(screen.getByRole("link", { name: new RegExp(name) })).toHaveAttribute("target", "_blank");
  rerender(line(false));
  expect(screen.queryByRole("link")).toBeNull();
});

it("names who is paged next only when the answer has it", () => {
  const line = () => <WhenItFails config={{ enabled: true, alertOnFailure: true, notificationProviders: [] }} channels={[]} state="ready" />;
  who = { paged: true, person: "Priya", target: "Primary", next: "Sam" };
  const { rerender } = render(line());
  expect(screen.getByText("Priya, then Sam")).toBeInTheDocument();
  who = { paged: true, person: "Priya", target: "Primary" };
  rerender(line());
  expect(screen.getByText("Priya (Primary)")).toBeInTheDocument();
});

it("leaves out what the person may not see, and never says nobody because of it", () => {
  who = { paged: true, target: "Sam" };
  const on = { enabled: true, alertOnFailure: true, incidentEnabled: false, notificationProviders: [] };
  const { rerender } = render(<WhenItFails config={on} channels={[]} state="ready" hideChannels hideIncidents />);
  for (const text of [/nobody/i, "Tells", "Opens", "Pages"]) expect(screen.queryByText(text)).toBeNull();
  // That alerts are off is in the monitor's own settings.
  rerender(<WhenItFails config={{ ...on, enabled: false }} channels={[]} state="ready" hideChannels hideIncidents />);
  expect(screen.getByText("Nobody is told")).toBeInTheDocument();
});
