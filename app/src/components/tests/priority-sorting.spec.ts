import type { Row } from "@tanstack/react-table";
import { columns as requirementColumns } from "@/components/requirements/columns";
import { columns as testColumns } from "./columns";

it.each([
  ["tests", testColumns],
  ["requirements", requirementColumns],
])("sorts %s by how important the priority is, not by its name", (_name, columns) => {
  const column = (columns as { accessorKey?: string; sortingFn?: unknown }[]).find((c) => c.accessorKey === "priority")!;
  const sort = column.sortingFn as (a: Row<unknown>, b: Row<unknown>, id: string) => number;
  const rows = ["high", "low", "medium"].map((priority) => ({ original: { priority } }) as Row<unknown>);
  expect(rows.sort((a, b) => sort(a, b, "priority")).map((row) => (row.original as { priority: string }).priority)).toEqual(["low", "medium", "high"]);
});
