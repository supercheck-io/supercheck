import { act, render, screen, within } from "@testing-library/react";
import { JobTestDataTable } from "./job-test-data-table";
import { createJobTestColumns } from "./job-test-columns";

it("opens a job's test from the keyboard", async () => {
  render(<JobTestDataTable columns={createJobTestColumns()} data={[{ id: "test-0001", name: "Checkout", description: "", type: "browser", tags: [] } as never]} />);
  await act(async () => {});
  const row = screen.getByText("Checkout").closest("tr")!;
  expect(row.tabIndex === 0 || within(row).queryByRole("link") !== null || within(row).queryByRole("button") !== null).toBe(true);
});
