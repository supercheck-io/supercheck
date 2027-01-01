import { fireEvent, render, screen } from "@testing-library/react";
import { TagSelector } from "./tag-selector";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
Element.prototype.scrollIntoView = jest.fn();

const smoke = { id: "t1", name: "smoke", color: null };
const open = (props: Partial<React.ComponentProps<typeof TagSelector>> = {}) => {
  const onChange = jest.fn();
  render(<TagSelector value={[]} onChange={onChange} availableTags={[smoke, { id: "t2", name: "login", color: null }]} {...props} />);
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Tags" }), { key: "Enter" });
  return { onChange, search: screen.getByPlaceholderText("Search or create tags...") };
};

it("selects the highlighted tag with Enter, not a new tag named like the search", () => {
  const onCreateTag = jest.fn().mockResolvedValue({ id: "new", name: "smo", color: null });
  const { onChange, search } = open({ onCreateTag });
  fireEvent.change(search, { target: { value: "smo" } });
  expect(screen.getByRole("option", { name: "smoke" })).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onCreateTag).not.toHaveBeenCalled();
  expect(onChange).toHaveBeenCalledWith([smoke]);
});

it("selects the highlighted tag with Enter for someone who may not create tags", () => {
  const { onChange, search } = open();
  fireEvent.change(search, { target: { value: "smo" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onChange).toHaveBeenCalledWith([smoke]);
});

it("leaves Enter to the Delete tag button", () => {
  const { onChange } = open({ onDeleteTag: jest.fn(), canDeleteTag: () => true });
  const remove = screen.getByRole("button", { name: "Delete tag login" });
  remove.focus();
  // false = the default (the button's own click) was cancelled.
  const kept = fireEvent.keyDown(remove, { key: "Enter" });
  expect(onChange).not.toHaveBeenCalled();
  expect(kept).toBe(true);
});

it("names the colours", () => {
  const { search } = open({ onCreateTag: jest.fn() });
  fireEvent.change(search, { target: { value: "brand-new" } });
  fireEvent.click(screen.getByRole("button", { name: "Choose tag color" }));
  expect(screen.getAllByRole("button").filter((button) => button.style.backgroundColor && !button.getAttribute("aria-label"))).toEqual([]);
});

it("creates a tag whose name is part of an existing one from its own option, last in the list", () => {
  const onCreateTag = jest.fn().mockResolvedValue({ id: "new", name: "smo", color: null });
  const { search } = open({ onCreateTag });
  fireEvent.change(search, { target: { value: "smo" } });
  expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["smoke", 'Create tag "smo"']);
  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onCreateTag).toHaveBeenCalledWith("smo", undefined);
});

it("creates with Enter when nothing matches, but not while an IME is composing", () => {
  const onCreateTag = jest.fn().mockResolvedValue({ id: "new", name: "brand-new", color: null });
  const { onChange, search } = open({ onCreateTag });
  fireEvent.change(search, { target: { value: "brand-new" } });
  fireEvent.keyDown(search, { key: "Enter", isComposing: true });
  expect(onCreateTag).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onCreateTag).toHaveBeenCalledWith("brand-new", undefined);
});
