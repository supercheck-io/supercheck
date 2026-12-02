import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { getCoreRowModel, useReactTable, type ColumnDef } from "@tanstack/react-table";

jest.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => null,
  DropdownMenuCheckboxItem: ({
    children,
    checked,
    onCheckedChange,
  }: {
    children: ReactNode;
    checked: boolean;
    onCheckedChange: (value: boolean) => void;
  }) => (
    <label>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
      {children}
    </label>
  ),
}));

import { DataTableViewOptions } from "./data-table-view-options";

type Row = { id: string; createdBy: string; lastRunAt: string | null; secret: string };

const columns: ColumnDef<Row>[] = [
  { accessorKey: "id", header: "ID" },
  { accessorKey: "createdBy", header: "Created by", meta: { label: "Created by" } },
  { accessorKey: "lastRunAt", header: "Last run" },
  { accessorKey: "secret", header: "Secret", enableHiding: false },
  { id: "actions", cell: () => null },
];

function TestTable() {
  const table = useReactTable({
    data: [{ id: "1", createdBy: "Ada", lastRunAt: null, secret: "x" }],
    columns,
    getCoreRowModel: getCoreRowModel(),
  });
  return <DataTableViewOptions table={table} />;
}

describe("DataTableViewOptions", () => {
  it("labels columns from meta and falls back to a readable column id", () => {
    render(<TestTable />);

    expect(screen.getByText("ID")).toBeInTheDocument();
    expect(screen.getByText("Created by")).toBeInTheDocument();
    expect(screen.getByText("Last Run At")).toBeInTheDocument();
    expect(screen.queryByText("createdBy")).not.toBeInTheDocument();
    expect(screen.queryByText("lastRunAt")).not.toBeInTheDocument();
  });

  it("does not list columns that cannot be hidden or have no accessor", () => {
    render(<TestTable />);

    expect(screen.queryByText("Secret")).not.toBeInTheDocument();
    expect(screen.queryByText("Actions")).not.toBeInTheDocument();
  });
});
