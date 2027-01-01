import { act, fireEvent, render, screen } from "@testing-library/react";
import { JobTestDataTable } from "./job-test-data-table";
import { createJobTestColumns } from "./job-test-columns";

it("opens a job's test from the keyboard", async () => {
  render(<JobTestDataTable columns={createJobTestColumns()} data={[{ id: "test-0001", name: "Checkout", description: "", type: "browser", tags: [] } as never]} />);
  await act(async () => {});
  const row = screen.getByText("Checkout").closest("tr")!;
  const open = jest.spyOn(window, "open").mockReturnValue(null);
  expect(row.tabIndex).toBe(0);
  fireEvent.keyDown(row, { key: "Enter" });
  expect(open).toHaveBeenCalledWith("/playground/test-0001", "_blank");
});
