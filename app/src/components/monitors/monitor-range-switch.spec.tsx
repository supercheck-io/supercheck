import { fireEvent, render, screen } from "@testing-library/react";
import { MonitorRangeSwitch, parseMonitorRange } from "./monitor-range-switch";

describe("parseMonitorRange", () => {
  it.each([
    ["7d", "7d"],
    ["30d", "30d"],
    ["24h", "24h"],
    [undefined, "24h"],
    [null, "24h"],
    ["90d", "24h"],
    [["7d", "30d"], "24h"],
  ])("reads %p as %p", (value, expected) => {
    expect(parseMonitorRange(value as never)).toBe(expected);
  });
});

describe("MonitorRangeSwitch", () => {
  it("marks the selected range and reports a pick", () => {
    const onChange = jest.fn();
    render(<MonitorRangeSwitch value="7d" onChange={onChange} />);
    expect(screen.getByRole("group", { name: "Time range" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "7d" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "24h" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "30d" })).toHaveAttribute("title", "Last 30 days");
    fireEvent.click(screen.getByRole("button", { name: "30d" }));
    expect(onChange).toHaveBeenCalledWith("30d");
  });
});
