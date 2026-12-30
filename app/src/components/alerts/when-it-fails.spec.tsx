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
