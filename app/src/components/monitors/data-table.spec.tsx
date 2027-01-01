import { fillColumnClass, fillColumnStyle } from "@/components/ui/table-fill";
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

  it("gives fill columns a capped share and lets other columns size themselves", async () => {
    const fillColumns: ColumnDef<Row>[] = [
      { accessorKey: "name", meta: { fill: true }, header: "Name", cell: ({ getValue }) => getValue() },
      { id: "target", meta: { fill: true }, header: "Target", cell: () => "https://example.com" },
      { id: "type", header: "Type", cell: () => "HTTP" },
      { id: "status", header: "Status", cell: () => "Up" },
      { id: "createdBy", header: "Created by", cell: () => "KK" },
      { id: "actions", header: () => null, cell: () => "menu" },
    ];
    render(<DataTable columns={fillColumns} data={rows(1)} pageSize={10} hideToolbar />, { wrapper });
    await act(async () => {});
    // Two fill columns split 30%.
    for (const [header, cell] of [["Name", "Monitor 0"], ["Target", "https://example.com"]]) {
      expect(screen.getByRole("columnheader", { name: header })).toHaveClass("max-w-0", "min-w-24");
      expect(screen.getByRole("columnheader", { name: header })).toHaveStyle({ width: "15%" });
      expect(screen.getByRole("cell", { name: cell })).toHaveStyle({ width: "15%" });
    }
    for (const [header, cell] of [["Type", "HTTP"], ["Status", "Up"]]) {
      expect(screen.getByRole("columnheader", { name: header })).not.toHaveClass("max-w-0");
      expect(screen.getByRole("cell", { name: cell }).getAttribute("style")).toBeNull();
    }
    // Audit columns hide below 2xl, in the header and the cells alike.
    expect(screen.getByRole("columnheader", { name: "Created by" })).toHaveClass("hidden", "2xl:table-cell");
    expect(screen.getByRole("cell", { name: "KK" })).toHaveClass("hidden", "2xl:table-cell");
    expect(fillColumnClass({ id: "createdBy", columnDef: { meta: { keepVisible: true } } } as never)).toBeUndefined();
    expect(fillColumnClass({ id: "createdAt", columnDef: { meta: { wideOnly: true } } } as never)).toBe("hidden min-[1700px]:table-cell");
    // A column's own share wins over the default.
    expect(fillColumnStyle({ column: { columnDef: { meta: { fill: true, fillShare: 12 } } }, getContext: () => ({}) } as never)).toEqual({ width: "12%" });
    // The row menu shrinks to its content.
    expect(screen.getByRole("cell", { name: "menu" })).toHaveStyle({ width: "1%" });
  });
});
