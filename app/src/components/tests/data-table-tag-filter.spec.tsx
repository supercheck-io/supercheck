import { render, screen } from "@testing-library/react";
import { DataTableTagFilter } from "./data-table-tag-filter";

jest.mock("@/hooks/use-tags", () => ({ useTags: () => ({ tags: [{ id: "t1", name: "checkout", color: null }], isLoading: false }) }));

it("names every tag that filters, also one that was deleted or renamed since", () => {
  const column = { id: "tags", getFilterValue: () => ["checkout", "gone"], getFacetedRowModel: () => undefined };
  render(<DataTableTagFilter column={column as never} />);
  expect(screen.getByText("checkout")).toBeInTheDocument();
  expect(screen.getByText("gone")).toBeInTheDocument();
});
