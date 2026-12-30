import { render } from "@testing-library/react";

jest.mock("@/hooks/use-on-call", () => ({
  useWhoIsPaged: () => ({ data: { who: { paged: true, person: "Sam", target: "Phone" } } }),
}));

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
