import { fireEvent, render, screen } from "@testing-library/react";
import { VariableDialog } from "./variable-dialog";

const open = (initialType: "file" | "variable") =>
  render(<VariableDialog open onOpenChange={jest.fn()} projectId="p1" onSuccess={jest.fn()} defaultType={initialType} />);

it("lets a keyboard user reach the file picker", () => {
  open("file");
  const drop = screen.getByText(/click to|drag|browse/i).closest(".border-dashed")!;
  const input = drop.querySelector('input[type="file"]')!;
  // Either the drop area (or a control in it) takes focus, or the file input itself is not display:none.
  const reachable = drop.matches('[tabindex="0"]') || drop.querySelector('button, [tabindex="0"]') || !input.classList.contains("hidden");
  expect(Boolean(reachable)).toBe(true);
});

it("links the name error to the name field", async () => {
  open("variable");
  const name = screen.getByLabelText("Variable Name *");
  fireEvent.change(name, { target: { value: "AB" } });
  fireEvent.submit(name.closest("form")!);
  expect(await screen.findByText(/between 4 and 20/, { selector: ".text-destructive" })).toBeInTheDocument();
  expect(name).toHaveAttribute("aria-invalid", "true");
  expect(name).toHaveAccessibleDescription(/4/);
});

it("asks before Escape throws away a typed value", () => {
  const onOpenChange = jest.fn();
  render(<VariableDialog open onOpenChange={onOpenChange} projectId="p1" onSuccess={jest.fn()} defaultType="variable" />);
  const name = screen.getByLabelText("Variable Name *");
  fireEvent.change(name, { target: { value: "BASE_URL" } });
  fireEvent.keyDown(name, { key: "Escape" });
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
  expect(screen.getByRole("alertdialog", { name: "Discard your changes?" })).toBeInTheDocument();
});

it("closes on Escape without asking when nothing was typed, or when it was typed back", () => {
  const onOpenChange = jest.fn();
  render(<VariableDialog open onOpenChange={onOpenChange} projectId="p1" onSuccess={jest.fn()} defaultType="variable" />);
  const name = screen.getByLabelText("Variable Name *");
  fireEvent.change(name, { target: { value: "A" } });
  fireEvent.change(name, { target: { value: "" } });
  fireEvent.keyDown(name, { key: "Escape" });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
