jest.mock("./data-table-row-actions", () => ({ DataTableRowActions: () => null }));
jest.mock("./job-context", () => ({ useJobContext: jest.fn(), JobStatusDisplay: () => null }));

import { render, screen } from "@testing-library/react";
import type { CellContext } from "@tanstack/react-table";

import { columns } from "./columns";
import type { Job } from "./schema";

const column = columns.find((candidate) => "accessorKey" in candidate && candidate.accessorKey === "cronSchedule")!;
const cell = column.cell as (ctx: CellContext<Job, unknown>) => React.ReactNode;
const show = (cron: string | null) => render(<>{cell({ row: { getValue: () => cron } } as unknown as CellContext<Job, unknown>)}</>);

it("shows the schedule in plain words with UTC, and the exact cron in the tooltip", () => {
  show("0 9,17 * * *");
  expect(screen.getByText("Daily at 09:00 and 17:00 UTC").closest("[title]")).toHaveAttribute("title", "0 9,17 * * * (UTC)");
});

it("says None, without a tooltip, for a job that has no schedule", () => {
  const { container } = show(null);
  expect(screen.getByText("None")).toBeInTheDocument();
  expect(container.querySelector("[title]")).toBeNull();
});
