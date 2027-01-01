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

describe("for a job", () => {
  const MAIL = { id: "c1", name: "Team mail", isEnabled: true };
  const UNREADABLE = { id: "c2", name: "Old chat", isEnabled: true, configUnavailable: true };
  const line = (config: object, channels: Array<typeof MAIL> = [MAIL]) =>
    render(<WhenItFails context="job" config={{ enabled: true, alertOnFailure: true, alertOnTimeout: true, notificationProviders: channels.map(({ id }) => id), ...config }} channels={channels} state="ready" />);

  beforeEach(() => { who = { paged: true, person: "Sam", target: "Phone" }; });

  it("says who is told, the incident and who is paged when a run fails", () => {
    line({});
    const section = screen.getByRole("region", { name: "When it fails" });
    expect(section).toHaveTextContent("TellsTeam mail");
    expect(section).toHaveTextContent("OpensSEV2 incident");
    expect(section).toHaveTextContent("PagesSam (Phone)");
  });

  it("names the timeout when only timeouts alert", () => {
    line({ alertOnFailure: false });
    const section = screen.getByRole("region", { name: "When it times out" });
    expect(section).toHaveTextContent("TellsTeam mail");
    expect(section).toHaveTextContent("OpensSEV1 incident");
  });

  it("opens no incident with alerts off, unlike a monitor", () => {
    line({ enabled: false, incidentEnabled: true });
    expect(screen.getByRole("region")).toHaveTextContent("Nobody is toldFailure alerts are off for this job");
  });

  it("does not promise a message when one channel that cannot be read stops the whole alert", () => {
    line({}, [MAIL, UNREADABLE]);
    expect(screen.getByRole("region")).not.toHaveTextContent("Team mail");
    expect(screen.getByRole("region")).toHaveTextContent("Nobody is told");
  });
});
