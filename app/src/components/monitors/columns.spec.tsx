import { act, render, renderHook, screen } from "@testing-library/react";
import { getCoreRowModel, getFilteredRowModel, useReactTable } from "@tanstack/react-table";

import { columns } from "./columns";
import type { Monitor } from "./schema";

jest.mock("./data-table-row-actions", () => ({ DataTableRowActions: () => null }));

const statusCell = (original: Partial<Monitor>) => {
  const column = columns.find((c) => "accessorKey" in c && c.accessorKey === "status")!;
  const cell = column.cell as (props: unknown) => React.ReactNode;
  return render(<>{cell({ row: { original: { id: "m-1", ...original }, getValue: () => original.status } })}</>);
};

it("shows the real status plus an icon-only maintenance chip while a window covers the monitor", () => {
  statusCell({ status: "down", inMaintenance: true });
  expect(screen.getByText("Down")).toBeInTheDocument();
  expect(screen.queryByText("Maintenance")).toBeNull();
  expect(screen.getByRole("img", { name: "In maintenance: alerts muted" })).toBeInTheDocument();
});

it("shows a heartbeat schedule in the body font, not the URL monospace", () => {
  const column = columns.find((c) => "accessorKey" in c && c.accessorKey === "target")!;
  const cell = column.cell as (props: unknown) => React.ReactNode;
  const original = { id: "h", type: "heartbeat", frequencyMinutes: 60, config: { heartbeat: { graceMinutes: 10 } } };
  render(<>{cell({ row: { original, getValue: () => "" } })}</>);
  const text = screen.getByText("Every 1 h, grace 10 min");
  expect(text).not.toHaveClass("font-mono");
});

it("shows only the status outside a window", () => {
  statusCell({ status: "up", inMaintenance: false });
  expect(screen.getByText("Up")).toBeInTheDocument();
  expect(screen.queryByTestId("monitor-maintenance-chip")).toBeNull();
});

describe("a monitor without a recent check", () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const running = { type: "http_request", status: "up", enabled: true, frequencyMinutes: 5, createdAt: ago(10_000) } as const;

  it("keeps its status and adds a hint with the time of the last check", () => {
    statusCell({ ...running, lastCheckAt: ago(180) });
    expect(screen.getByText("Up")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "No recent check. Last one 3h ago." })).toBeInTheDocument();
  });

  it("appears on a page left open, although the row itself never changes", () => {
    jest.useFakeTimers();
    try {
      statusCell({ ...running, lastCheckAt: ago(14) });
      expect(screen.queryByTestId("monitor-missing-checks-chip")).toBeNull();
      act(() => jest.advanceTimersByTime(2 * 60_000));
      expect(screen.getByRole("img", { name: "No recent check. Last one 16m ago." })).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it("says when no check has run yet, also next to maintenance", () => {
    statusCell({ ...running, status: "pending", lastCheckAt: null, inMaintenance: true });
    expect(screen.getByRole("img", { name: "No check has run yet." })).toBeInTheDocument();
    expect(screen.getByTestId("monitor-maintenance-chip")).toBeInTheDocument();
  });

  it.each<[string, Partial<Monitor>]>([
    ["checked on time", { lastCheckAt: ago(14) }],
    ["paused", { status: "paused", lastCheckAt: ago(180) }],
    ["a heartbeat", { type: "heartbeat", lastCheckAt: ago(180) }],
  ])("shows no hint when it is %s", (_name, over) => {
    statusCell({ ...running, ...over });
    expect(screen.queryByTestId("monitor-missing-checks-chip")).toBeNull();
  });
});

it("never shows two Maintenance pills", () => {
  statusCell({ status: "maintenance", inMaintenance: true });
  expect(screen.getAllByText("Maintenance")).toHaveLength(1);
});

it("the Maintenance filter matches a covered monitor whatever its status", () => {
  const column = columns.find((c) => "accessorKey" in c && c.accessorKey === "status")!;
  const filter = column.filterFn as (row: unknown, id: string, value: string[]) => boolean;
  const row = (original: Partial<Monitor>) => ({ original, getValue: () => original.status });
  expect(filter(row({ status: "down", inMaintenance: true }), "status", ["maintenance"])).toBe(true);
  expect(filter(row({ status: "down", inMaintenance: false }), "status", ["maintenance"])).toBe(false);
  expect(filter(row({ status: "down", inMaintenance: true }), "status", ["up"])).toBe(false);
  expect(filter(row({ status: "up" }), "status", ["up"])).toBe(true);
});

it("the Tags filter keeps monitors with any picked tag, by exact name", () => {
  const monitor = (id: string, names: string[]) =>
    ({ id, name: id, type: "website", target: "", status: "up", tags: names.map((name) => ({ id: name, name, color: null })) }) as unknown as Monitor;
  const data = [monitor("a", ["api"]), monitor("b", ["api-v2", "prod"]), monitor("c", [])];
  const { result } = renderHook(() =>
    useReactTable({ data, columns, getCoreRowModel: getCoreRowModel(), getFilteredRowModel: getFilteredRowModel() }),
  );
  const visible = (value: string[] | undefined) => {
    act(() => result.current.getColumn("tags")!.setFilterValue(value));
    return result.current.getRowModel().rows.map((row) => row.original.id);
  };
  expect(visible(["api"])).toEqual(["a"]);
  expect(visible(["api", "prod"])).toEqual(["a", "b"]);
  expect(visible(undefined)).toEqual(["a", "b", "c"]);
});

it("the search box still matches by name with the Tags column present, and never searches the tag array", () => {
  const monitor = (id: string, names: string[]) =>
    ({ id, name: id, type: "website", target: "", status: "up", tags: names.map((name) => ({ id: name, name, color: null })) }) as unknown as Monitor;
  // First row has tags, so TanStack sees the array value when it decides which columns are searchable.
  const data = [monitor("checkout", ["api"]), monitor("billing", [])];
  const { result } = renderHook(() =>
    useReactTable({ data, columns, globalFilterFn: "auto", getCoreRowModel: getCoreRowModel(), getFilteredRowModel: getFilteredRowModel() }),
  );
  expect(result.current.getColumn("tags")!.getCanGlobalFilter()).toBe(false);
  act(() => result.current.setGlobalFilter("bill"));
  expect(result.current.getRowModel().rows.map((row) => row.original.id)).toEqual(["billing"]);
});

it("shows a heartbeat's derived state, the same as its detail page", () => {
  // Just pinged: the worker sweep has not moved the stored status off pending yet.
  statusCell({ type: "heartbeat", status: "pending", heartbeat: { state: "up" } as Monitor["heartbeat"] });
  expect(screen.getByText("Up")).toBeInTheDocument();
  expect(screen.queryByText("Pending")).toBeNull();
});

it("the Status filter matches the state a heartbeat's badge shows", () => {
  const column = columns.find((c) => "accessorKey" in c && c.accessorKey === "status")!;
  const filter = column.filterFn as (row: unknown, id: string, value: string[]) => boolean;
  const row = (original: Partial<Monitor>) => ({ original, getValue: () => original.status });
  const down = row({ type: "heartbeat", status: "pending", heartbeat: { state: "down" } as Monitor["heartbeat"] });
  expect(filter(down, "status", ["down"])).toBe(true);
  expect(filter(down, "status", ["pending"])).toBe(false);
  expect(filter(row({ type: "heartbeat", status: "up", heartbeat: { state: "late" } as Monitor["heartbeat"] }), "status", ["up"])).toBe(true);
  expect(filter(row({ type: "website", status: "pending" }), "status", ["pending"])).toBe(true);
});

it("the Status facet counts a heartbeat under the state its badge shows", () => {
  const column = columns.find((c) => "accessorKey" in c && c.accessorKey === "status")!;
  const unique = (column as unknown as { getUniqueValues: (row: unknown) => unknown[] }).getUniqueValues;
  expect(unique({ type: "heartbeat", status: "pending", heartbeat: { state: "down" } })).toEqual(["down"]);
  expect(unique({ type: "website", status: "pending" })).toEqual(["pending"]);
});

it("shows the title of a synthetic monitor's test, not its id", () => {
  const column = columns.find((c) => "accessorKey" in c && c.accessorKey === "target")!;
  const cell = column.cell as (props: unknown) => React.ReactNode;
  const original = { id: "s", type: "synthetic_test", frequencyMinutes: 60, config: { testId: "t-1", testTitle: "Checkout works" } };
  render(<>{cell({ row: { original, getValue: () => "t-1" } })}</>);
  expect(screen.getByText("Checkout works")).toBeInTheDocument();
  expect(screen.queryByText("t-1")).toBeNull();
});
