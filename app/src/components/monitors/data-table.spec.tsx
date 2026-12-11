import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ColumnDef } from "@tanstack/react-table";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { DataTable } from "./data-table";

type Row = { id: string; name: string };
const columns: ColumnDef<Row>[] = [{ accessorKey: "name", header: "Name" }];
const rows = (n: number, suffix = "") => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, name: `Monitor ${i}${suffix}` }));

const client = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

describe("monitors DataTable paging", () => {
  it("keeps the current page when the list refreshes with new data", async () => {
    const view = render(<DataTable columns={columns} data={rows(25)} pageSize={10} hideToolbar />, { wrapper });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: /next page/i }));
    expect(screen.getByText("Monitor 10")).toBeInTheDocument();
    // A poll brings a new array with changed rows but the same count.
    view.rerender(<DataTable columns={columns} data={rows(25, " ")} pageSize={10} hideToolbar />);
    await act(async () => {});
    expect(screen.getByText("Monitor 10")).toBeInTheDocument();
    // The page goes back only when it no longer exists.
    view.rerender(<DataTable columns={columns} data={rows(5)} pageSize={10} hideToolbar />);
    await act(async () => {});
    expect(screen.getByText("Monitor 0")).toBeInTheDocument();
  });

  it("gives fill columns two shares and every other data column one", async () => {
    const fillColumns: ColumnDef<Row>[] = [
      { accessorKey: "name", meta: { fill: true }, header: "Name", cell: ({ getValue }) => getValue() },
      { id: "target", meta: { fill: true }, header: "Target", cell: () => "https://example.com" },
      { id: "type", header: "Type", cell: () => "HTTP" },
      { id: "status", header: "Status", cell: () => "Up" },
      { id: "actions", header: () => null, cell: () => "menu" },
    ];
    render(<DataTable columns={fillColumns} data={rows(1)} pageSize={10} hideToolbar />, { wrapper });
    await act(async () => {});
    // Two fills and two other columns: 6 shares, so 33.33% per fill and 16.67% per other column.
    for (const [header, cell] of [["Name", "Monitor 0"], ["Target", "https://example.com"]]) {
      expect(screen.getByRole("columnheader", { name: header })).toHaveClass("max-w-0", "min-w-28");
      expect(screen.getByRole("columnheader", { name: header })).toHaveStyle({ width: "33.33%" });
      expect(screen.getByRole("cell", { name: cell })).toHaveStyle({ width: "33.33%" });
    }
    for (const [header, cell] of [["Type", "HTTP"], ["Status", "Up"]]) {
      expect(screen.getByRole("columnheader", { name: header })).not.toHaveClass("max-w-0");
      expect(screen.getByRole("columnheader", { name: header })).toHaveStyle({ width: "16.67%" });
      expect(screen.getByRole("cell", { name: cell })).toHaveStyle({ width: "16.67%" });
    }
    // The row menu keeps its natural width.
    expect(screen.getByRole("cell", { name: "menu" }).getAttribute("style")).toBeNull();
  });
});
