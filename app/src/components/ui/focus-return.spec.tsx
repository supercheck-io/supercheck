import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "./alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "./sheet";

const surfaces = {
  "dialog with an autofocused field": ({ open, setOpen }: SurfaceProps) => (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogTitle>Title</DialogTitle>
        <DialogDescription>Body</DialogDescription>
        <input autoFocus aria-label="Name" />
      </DialogContent>
    </Dialog>
  ),
  "alert dialog": ({ open, setOpen }: SurfaceProps) => (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogContent>
        <AlertDialogTitle>Title</AlertDialogTitle>
        <AlertDialogDescription>Body</AlertDialogDescription>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
      </AlertDialogContent>
    </AlertDialog>
  ),
  sheet: ({ open, setOpen }: SurfaceProps) => (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent>
        <SheetTitle>Title</SheetTitle>
        <SheetDescription>Body</SheetDescription>
      </SheetContent>
    </Sheet>
  ),
};

type SurfaceProps = { open: boolean; setOpen: (open: boolean) => void };

function Page({ Surface }: { Surface: (props: SurfaceProps) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open it</button>
      <Surface open={open} setOpen={setOpen} />
    </>
  );
}

it.each(Object.entries(surfaces))("returns focus to the button that opened a state-controlled %s", async (_name, Surface) => {
  render(<Page Surface={Surface} />);
  const opener = screen.getByRole("button", { name: "Open it" });
  opener.focus();
  fireEvent.click(opener);
  const dialog = (await screen.findByText("Title")).closest<HTMLElement>('[role="dialog"], [role="alertdialog"]')!;
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(opener).toHaveFocus();
});
