import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { getCoreRowModel, getFilteredRowModel, useReactTable } from "@tanstack/react-table";

import type { DayBar } from "@/lib/monitor-day";
import { columns } from "./columns";
import { DataTableViewOptions } from "./data-table-view-options";
import type { Monitor } from "./schema";

jest.mock("./data-table-row-actions", () => ({ DataTableRowActions: () => null }));

const column = columns.find((c) => "accessorKey" in c && c.accessorKey === "last24h")!;
const bars = (...last: DayBar[]): DayBar[] => [...Array<DayBar>(24 - last.length).fill("none"), ...last];
const full = { uptime: 99.9305, checks: 1440, failed: 1, avgResponseMs: 159, bars: [...Array<DayBar>(23).fill("up"), "partial" as const] };
const empty = { uptime: null, checks: 0, failed: 0, avgResponseMs: null, bars: bars() };
const show = (monitor: Partial<Monitor>) => {
  const cell = column.cell as (props: unknown) => React.ReactNode;
  return render(<>{cell({ row: { original: { id: "m-1", type: "website", status: "up", lastCheckAt: "2026-12-01T00:00:00Z", ...monitor } } })}</>);
};
const drawn = (view: { container: HTMLElement }) => [...view.container.querySelectorAll("[data-bar]")].map((bar) => bar.getAttribute("data-bar"));

it("draws one bar per hour, oldest first, and the uptime as the monitor page writes it", () => {
  const view = show({ last24h: full });
  expect(drawn(view)).toEqual(full.bars);
  expect(screen.getByText("99.93% up")).toBeInTheDocument();
});

it("says the uptime, the failed checks, the average response and the hours to a screen reader, and on focus", async () => {
  const view = show({ last24h: full });
  expect(screen.getByText("99.93% uptime in the last 24 hours. 1 of 1,440 checks failed. Average response 159 ms. Hours: 23 up, 1 some failed.")).toHaveClass("sr-only");
  const stop = view.container.querySelector<HTMLElement>("[tabindex='0']")!;
  await act(async () => stop.focus());
  expect(screen.getByRole("tooltip")).toHaveTextContent("1 of 1,440 checks failed");
});

it("says since when a monitor is down", () => {
  const at = new Date();
  at.setHours(0, 0, 0, 0);
  show({ status: "down", lastStatusChangeAt: at.toISOString(), last24h: { ...full, bars: bars("down") } });
  expect(screen.getByText("Down since 12:00 AM")).toHaveClass("text-failure");
});

it("shows only the date of an older outage, and its time in the details", () => {
  show({ status: "down", lastStatusChangeAt: new Date(2026, 10, 28, 2, 30).toISOString(), last24h: full });
  expect(screen.getByText("Down since Nov 28")).toBeInTheDocument();
  expect(screen.getByText(/^Down since Nov 28, 2:30 AM\. 99\.93% uptime/)).toHaveClass("sr-only");
});

it("says Down alone when the time of the change is unknown", () => {
  show({ status: "down", lastStatusChangeAt: null, last24h: full });
  expect(screen.getByText("Down")).toBeInTheDocument();
});

it("says Paused for a paused monitor and keeps the bars from before the pause", () => {
  const view = show({ status: "paused", last24h: { ...full, bars: bars("up", "none") } });
  expect(screen.getByText("Paused")).toBeInTheDocument();
  expect(drawn(view)).toEqual(bars("up", "none"));
});

it("tells a new monitor from one that had no check in the last day", () => {
  show({ status: "pending", lastCheckAt: null, last24h: empty });
  expect(screen.getByText("No checks yet")).toBeInTheDocument();
  expect(screen.getByText("No checks in the last 24 hours.")).toHaveClass("sr-only");
  show({ status: "up", last24h: empty });
  expect(screen.getByText("No checks")).toBeInTheDocument();
});

it("shows the uptime of a resumed monitor that waits for its first check", () => {
  show({ status: "pending", last24h: full });
  expect(screen.getByText("99.93% up")).toBeInTheDocument();
});

it("uses the state a heartbeat's badge shows, and has no response time for it", () => {
  const last24h = { uptime: 50, checks: 2, failed: 1, avgResponseMs: 90_000, bars: bars("up", "down") };
  show({ type: "heartbeat", status: "pending", heartbeat: { state: "down" } as Monitor["heartbeat"], lastStatusChangeAt: null, last24h });
  expect(screen.getByText("Down")).toBeInTheDocument();
  expect(screen.queryByText(/Average response/)).toBeNull();
});

it("names maintenance in words, and still shows the uptime", () => {
  show({ status: "up", inMaintenance: true, last24h: { ...full, uptime: 100, failed: 0, bars: bars("up", "maintenance") } });
  expect(screen.getByText("100.00% up")).toBeInTheDocument();
  expect(screen.getByText(/Hours: 1 up, 1 maintenance, 22 no checks/)).toBeInTheDocument();
});

it("says maintenance, not missing checks, when no check counted because of it, without an average", () => {
  show({ inMaintenance: true, last24h: { ...empty, avgResponseMs: 120, bars: Array<DayBar>(24).fill("maintenance") } });
  expect(screen.getByText("In maintenance, no checks counted. Hours: 24 maintenance.")).toHaveClass("sr-only");
});

it("holds its place while loading and shows a dash when the bars could not be loaded", () => {
  const loading = show({});
  expect(screen.getByText("Loading the last 24 hours")).toBeInTheDocument();
  const size = loading.container.firstElementChild!.className;
  loading.unmount();
  const failed = show({ last24h: null });
  expect(screen.getByText("—")).toBeInTheDocument();
  expect(screen.getByText("The last 24 hours could not be loaded")).toBeInTheDocument();
  for (const name of ["h-8", "w-[112px]"]) {
    expect(size).toContain(name);
    expect(failed.container.firstElementChild).toHaveClass(name);
  }
});

it("comes after Status, is on at first, can be switched off in View, and is neither sorted nor searched", async () => {
  const data = [{ id: "a", name: "Checkout", type: "website", target: "", status: "up", last24h: full }] as unknown as Monitor[];
  const { result } = renderHook(() => useReactTable({ data, columns, getCoreRowModel: getCoreRowModel(), getFilteredRowModel: getFilteredRowModel() }));
  const ids = result.current.getVisibleLeafColumns().map((c) => c.id);
  expect(ids[ids.indexOf("status") + 1]).toBe("last24h");
  expect(result.current.getColumn("last24h")!.getCanSort()).toBe(false);
  expect(result.current.getColumn("last24h")!.getCanGlobalFilter()).toBe(false);
  render(<DataTableViewOptions table={result.current} />);
  fireEvent.keyDown(screen.getByRole("button", { name: "View" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Last 24 hours", checked: true }));
  expect(result.current.getColumn("last24h")!.getIsVisible()).toBe(false);
});
