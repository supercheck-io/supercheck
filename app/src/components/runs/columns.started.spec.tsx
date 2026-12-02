jest.mock("./data-table-row-actions", () => ({ DataTableRowActions: () => null }));

import { render, screen } from "@testing-library/react";
import type { CellContext } from "@tanstack/react-table";

import { formatTimestamp } from "@/lib/date-utils";
import { columns, createColumns } from "./columns";
import type { TestRun } from "./schema";

const column = columns.find((candidate) => "accessorKey" in candidate && candidate.accessorKey === "startedAt")!;
const cell = column.cell as (ctx: CellContext<TestRun, unknown>) => React.ReactNode;
const startedAt = "2026-11-28T18:00:01.171Z";

it("shows the relative start, with the full timestamp and zone on hover", () => {
  render(<>{cell({ row: { getValue: () => startedAt } } as unknown as CellContext<TestRun, unknown>)}</>);
  expect(screen.getByTitle(formatTimestamp(startedAt))).toBeInTheDocument();
});

it("in the compact phone layout, also shows the duration under the start", () => {
  const compact = createColumns(undefined, false, false, true).find((c) => "accessorKey" in c && c.accessorKey === "startedAt")!;
  const values: Record<string, unknown> = { startedAt, duration: "42s" };
  const render$ = compact.cell as (ctx: CellContext<TestRun, unknown>) => React.ReactNode;
  render(<>{render$({ row: { getValue: (key: string) => values[key] } } as unknown as CellContext<TestRun, unknown>)}</>);
  expect(screen.getByTitle(formatTimestamp(startedAt))).toBeInTheDocument();
  expect(screen.getByText("42s")).toBeInTheDocument();
});
