import { fireEvent, render, screen } from "@testing-library/react";
import { DataTableTagFilter } from "./data-table-tag-filter";

jest.mock("@/hooks/use-tags", () => ({ useTags: () => ({ tags: [{ id: "t1", name: "checkout", color: null }], isLoading: false }) }));

Element.prototype.scrollIntoView = jest.fn(); // jsdom has none, and the list calls it

it("names every tag that filters, also one that was deleted or renamed since", () => {
  const column = { id: "tags", getFilterValue: () => ["checkout", "gone"], getFacetedRowModel: () => undefined, setFilterValue: jest.fn() };
  render(<DataTableTagFilter column={column as never} />);
  expect(screen.getByText("checkout")).toBeInTheDocument();
  expect(screen.getByText("gone")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(screen.getByRole("option", { name: "gone" }));
  expect(column.setFilterValue).toHaveBeenCalledWith(["checkout"]);
});
