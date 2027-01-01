import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { AlertDialog, AlertDialogAction, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "./alert-dialog";

// The list drops the row in the same update that closes the dialog, as a refetch or a local filter does.
function List() {
  const [rows, setRows] = useState(["one", "two"]);
  const [asked, setAsked] = useState<string | null>(null);
  return (
    <main id="main-content" tabIndex={-1}>
      {rows.map((row) => <button key={row} onClick={() => setAsked(row)}>Delete {row}</button>)}
      <AlertDialog open={asked !== null} onOpenChange={(open) => !open && setAsked(null)}>
        <AlertDialogContent>
          <AlertDialogTitle>Delete</AlertDialogTitle>
          <AlertDialogDescription>Sure?</AlertDialogDescription>
          <AlertDialogAction onClick={() => { setRows((all) => all.filter((row) => row !== asked)); setAsked(null); }}>Yes</AlertDialogAction>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}

it("does not drop focus on the body when the deleted row held the opener", async () => {
  render(<List />);
  const opener = screen.getByRole("button", { name: "Delete one" });
  opener.focus();
  fireEvent.click(opener);
  fireEvent.click(await screen.findByRole("button", { name: "Yes" }));
  expect(screen.queryByRole("button", { name: "Delete one" })).toBeNull();
  await new Promise((done) => setTimeout(done, 20));
  expect(document.activeElement).not.toBe(document.body);
});
