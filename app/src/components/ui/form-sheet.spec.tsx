import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import {
  FormSheet,
  FormSheetBody,
  FormSheetContent,
  FormSheetDescription,
  FormSheetFooter,
  FormSheetForm,
  FormSheetHeader,
  FormSheetTitle,
  FormSheetTrigger,
  type FormSheetSize,
} from "./form-sheet";

function Example({
  size,
  onSubmit = jest.fn(),
  onOpenChange,
}: {
  size?: FormSheetSize;
  onSubmit?: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open from state
      </button>
      <FormSheet
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          onOpenChange?.(next);
        }}
      >
        <FormSheetContent size={size}>
          <FormSheetHeader>
            <FormSheetTitle>Add service</FormSheetTitle>
            <FormSheetDescription>Who owns it and where it runs</FormSheetDescription>
          </FormSheetHeader>
          <FormSheetForm
            onSubmit={(event) => {
              event.preventDefault();
              onSubmit();
            }}
          >
            <FormSheetBody>
              <label htmlFor="name">Name</label>
              <input id="name" />
            </FormSheetBody>
            <FormSheetFooter>
              <button type="button" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button type="submit">Save</button>
            </FormSheetFooter>
          </FormSheetForm>
        </FormSheetContent>
      </FormSheet>
    </>
  );
}

const openSheet = () => {
  fireEvent.click(screen.getByRole("button", { name: "Open from state" }));
  return screen.getByRole("dialog", { name: "Add service" });
};

describe("FormSheet", () => {
  it("renders an accessible dialog with header, one scroll body and a pinned footer", () => {
    render(<Example />);
    const sheet = openSheet();

    expect(sheet).toHaveAccessibleDescription("Who owns it and where it runs");
    expect(sheet.querySelector('[data-slot="form-sheet-header"]')).toHaveClass("shrink-0", "border-b", "pr-12");
    expect(sheet.querySelector('[data-slot="form-sheet-footer"]')).toHaveClass("shrink-0", "border-t", "sm:justify-end");
    // One scroll area: only the body scrolls, the sheet itself clips.
    expect(sheet.querySelectorAll(".overflow-y-auto")).toHaveLength(1);
    expect(sheet.querySelector('[data-slot="form-sheet-body"]')).toHaveClass("overflow-y-auto", "min-h-0", "flex-1");
    expect(sheet).toHaveClass("overflow-hidden");
  });

  it("fills a narrow screen and caps its width from 640px up", () => {
    render(<Example />);
    const sheet = openSheet();
    expect(sheet).toHaveClass("w-full", "sm:max-w-xl", "inset-y-0", "right-0");
    expect(sheet).not.toHaveClass("w-3/4");
    expect(sheet).not.toHaveClass("sm:max-w-sm");
    expect(sheet).toHaveAttribute("data-size", "default");
  });

  it.each([
    ["lg", ["sm:max-w-3xl"]],
    ["xl", ["sm:max-w-3xl", "lg:max-w-5xl"]],
  ] as const)("applies the %s width token", (size, classes) => {
    render(<Example size={size} />);
    const sheet = openSheet();
    expect(sheet).toHaveClass("w-full", ...classes);
    expect(sheet).not.toHaveClass("sm:max-w-xl");
  });

  it("keeps the fields and the footer submit button in one form", () => {
    const onSubmit = jest.fn();
    render(<Example onSubmit={onSubmit} />);
    openSheet();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect((screen.getByLabelText("Name") as HTMLInputElement).form).toBe(save.form);
    fireEvent.click(save);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("closes with the X and with Escape, and returns focus to the button that opened it", async () => {
    const onOpenChange = jest.fn();
    render(<Example onOpenChange={onOpenChange} />);
    const opener = screen.getByRole("button", { name: "Open from state" });
    opener.focus();
    openSheet();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());

    openSheet();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onOpenChange).toHaveBeenCalledTimes(2);
  });

  it("returns focus to a row's menu button when a menu item opened the sheet", async () => {
    function MenuExample() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button">Row actions</button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => setOpen(true)}>Edit</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <FormSheet open={open} onOpenChange={setOpen}>
            <FormSheetContent>
              <FormSheetHeader>
                <FormSheetTitle>Edit row</FormSheetTitle>
                <FormSheetDescription>From a menu</FormSheetDescription>
              </FormSheetHeader>
              <FormSheetBody>Body</FormSheetBody>
            </FormSheetContent>
          </FormSheet>
        </>
      );
    }
    render(<MenuExample />);
    const menuButton = screen.getByRole("button", { name: "Row actions" });
    menuButton.focus();
    fireEvent.keyDown(menuButton, { key: "Enter" });
    const item = await screen.findByRole("menuitem", { name: "Edit" });
    item.focus();
    // The menu closes and focus falls to <body> before the sheet mounts.
    fireEvent.click(item);
    (document.activeElement as HTMLElement | null)?.blur();
    await screen.findByRole("dialog", { name: "Edit row" });

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(menuButton).toHaveFocus());
  });

  it("lets a long title wrap instead of cutting it off", () => {
    render(<Example />);
    const title = within(openSheet()).getByRole("heading", { name: "Add service" });
    expect(title).toHaveClass("wrap-anywhere", "min-w-0");
    expect(title).not.toHaveClass("truncate");
  });

  it("opens from a trigger", () => {
    render(
      <FormSheet>
        <FormSheetTrigger asChild>
          <button type="button">View</button>
        </FormSheetTrigger>
        <FormSheetContent>
          <FormSheetHeader>
            <FormSheetTitle>Details</FormSheetTitle>
            <FormSheetDescription>Read only</FormSheetDescription>
          </FormSheetHeader>
          <FormSheetBody>Body</FormSheetBody>
        </FormSheetContent>
      </FormSheet>
    );
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(screen.getByRole("dialog", { name: "Details" })).toHaveTextContent("Body");
  });
});
