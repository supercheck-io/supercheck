import { act, fireEvent, render, screen, within } from "@testing-library/react";

import TestSelector from "./test-selector";

const mockTests = Array.from({ length: 12 }, (_, i) => ({ id: `test-${i}`, name: `Checkout ${i}`, type: "browser", tags: [] }));
let mockSearchLoading = false;
jest.mock("@/hooks/use-tests", () => ({
  // Like the server: a search returns only the tests that match it.
  useTests: ({ search }: { search?: string }) => (search && mockSearchLoading ? { tests: undefined, loading: true } : { tests: mockTests.filter((test) => test.name.includes(search ?? "")), loading: false }),
}));

beforeEach(() => { mockSearchLoading = false; });

function openDialog() {
  render(<TestSelector onTestsSelected={jest.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Select Tests" }));
  return screen.getByRole("dialog", { name: "Select Tests" });
}

it("names the search field and the page buttons", () => {
  const dialog = openDialog();
  expect(within(dialog).getByRole("textbox")).toHaveAttribute("aria-label", "Search tests");
  expect(within(dialog).getByRole("button", { name: "Previous page" })).toBeDisabled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Next page" }));
  expect(within(dialog).getByText("Page 2 of 2")).toBeInTheDocument();
  expect(within(dialog).getByText("Checkout 11")).toBeInTheDocument();
});

it("says that no test matches the search once the search has run", () => {
  jest.useFakeTimers();
  try {
    const dialog = openDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Search tests" }), { target: { value: "zzz" } });
    expect(within(dialog).getByText("Searching...")).toBeInTheDocument();
    act(() => { jest.advanceTimersByTime(300); });
    expect(within(dialog).getByText("No tests match your search.")).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it("keeps the search field and its focus while a search loads", () => {
  jest.useFakeTimers();
  mockSearchLoading = true;
  try {
    const dialog = openDialog();
    const search = within(dialog).getByRole("textbox", { name: "Search tests" });
    search.focus();
    fireEvent.change(search, { target: { value: "checkout" } });
    act(() => { jest.advanceTimersByTime(300); });
    expect(search).toHaveFocus();
    expect(within(dialog).getByText("Searching...")).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it("adds the tests ticked in every search, not only in the last one", () => {
  jest.useFakeTimers();
  const onTestsSelected = jest.fn();
  try {
    render(<TestSelector onTestsSelected={onTestsSelected} />);
    fireEvent.click(screen.getByRole("button", { name: "Select Tests" }));
    const dialog = screen.getByRole("dialog", { name: "Select Tests" });
    for (const name of ["Checkout 7", "Checkout 3"]) {
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Search tests" }), { target: { value: name } });
      act(() => { jest.advanceTimersByTime(300); });
      fireEvent.click(within(dialog).getByText(name));
    }
    expect(dialog).toHaveTextContent("2 tests selected");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Selected Tests" }));
    expect(onTestsSelected.mock.calls[0][0].map((test: { id: string }) => test.id)).toEqual(["test-7", "test-3"]);
  } finally {
    jest.useRealTimers();
  }
});
