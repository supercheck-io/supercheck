import type { ColumnDef, Table } from "@tanstack/react-table";
import { fireEvent, render, screen } from "@testing-library/react";

import { AdminDataTable } from "./admin-data-table";

type Row = { id: string; name: string };

const columns: ColumnDef<Row>[] = [
  { accessorKey: "name", header: "Name", cell: ({ row }) => row.original.name },
];

const rows = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) => ({ id: `r${i}`, name: `Row ${String(i).padStart(2, "0")}` }));

function SearchToolbar({ table }: { table: Table<Row> }) {
  return (
    <input
      aria-label="Search"
      value={(table.getState().globalFilter as string) ?? ""}
      onChange={(event) => table.setGlobalFilter(event.target.value)}
    />
  );
}

function Harness(props: { data: Row[] }) {
  return (
    <AdminDataTable
      columns={columns}
      data={props.data}
      toolbar={SearchToolbar}
      keepPageOnDataChange
      itemName="logs"
      meta={{ globalFilterColumns: ["name"] }}
    />
  );
}

it("starts a filtered keep-page table at its first page instead of a page that no longer exists", async () => {
  render(<Harness data={rows(25)} />);
  expect(await screen.findByText("Row 00")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
  fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
  expect(screen.getByText("Page 3 of 3")).toBeInTheDocument();

  fireEvent.change(screen.getByRole("textbox", { name: "Search" }), { target: { value: "Row 00" } });

  expect(await screen.findByText("Row 00")).toBeInTheDocument();
  expect(screen.getByText("Page 1 of 1")).toBeInTheDocument();
  expect(screen.queryByText(/No matching/)).not.toBeInTheDocument();
});

it("keeps the current page when rows stream in", async () => {
  const { rerender } = render(<Harness data={rows(15)} />);
  expect(await screen.findByText("Row 00")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
  expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
  expect(screen.getByText("Row 10")).toBeInTheDocument();

  rerender(<Harness data={rows(25)} />);
  expect(screen.getByText("Page 2 of 3")).toBeInTheDocument();
  expect(screen.getByText("Row 10")).toBeInTheDocument();
});
