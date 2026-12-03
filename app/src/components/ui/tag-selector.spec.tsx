import { fireEvent, render, screen } from "@testing-library/react";
import { TagSelector } from "./tag-selector";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

// cmdk scrolls the active item into view; jsdom has no layout.
Element.prototype.scrollIntoView = jest.fn();

const tags = [{ id: "t1", name: "a-very-long-tag-name", color: null }];

it("opens from the keyboard and names the field", () => {
  render(<TagSelector value={[]} onChange={jest.fn()} availableTags={tags} />);
  const combobox = screen.getByRole("combobox", { name: "Tags" });
  expect(combobox).toHaveAttribute("tabindex", "0");
  fireEvent.keyDown(combobox, { key: "Enter" });
  expect(screen.getByPlaceholderText("Search or create tags...")).toBeInTheDocument();
});

it("cannot be focused or opened while disabled", () => {
  render(<TagSelector value={[]} onChange={jest.fn()} availableTags={tags} disabled />);
  const combobox = screen.getByRole("combobox", { name: "Tags" });
  expect(combobox).toHaveAttribute("tabindex", "-1");
  fireEvent.keyDown(combobox, { key: "Enter" });
  expect(screen.queryByPlaceholderText("Search or create tags...")).toBeNull();
});

it("truncates a long selected tag and keeps the full name on hover", () => {
  render(<TagSelector value={tags} onChange={jest.fn()} availableTags={tags} />);
  const name = screen.getByText("a-very-long-tag-name");
  expect(name).toHaveClass("truncate");
  expect(name).toHaveAttribute("title", "a-very-long-tag-name");
});

it("removes a selected tag from a labelled, focusable button without opening the picker", () => {
  const onChange = jest.fn();
  render(<TagSelector value={tags} onChange={onChange} availableTags={tags} />);
  const remove = screen.getByRole("button", { name: "Remove a-very-long-tag-name" });
  remove.focus();
  expect(remove).toHaveFocus();
  fireEvent.keyDown(remove, { key: "Enter" });
  fireEvent.click(remove);
  expect(onChange).toHaveBeenCalledWith([]);
  expect(screen.queryByPlaceholderText("Search or create tags...")).toBeNull();
});
