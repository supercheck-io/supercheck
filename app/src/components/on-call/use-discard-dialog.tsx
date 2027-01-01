"use client";

import { useState } from "react";

import { useLeavePageDialog } from "@/components/shared/leave-page-dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

/** For a form in a sheet: `close` asks first while there are unsaved changes. Render `dialog` inside the sheet. `subject` starts the sentence. */
export function useDiscardDialog(changed: boolean, subject: string, onClose: () => void) {
  const [asking, setAsking] = useState(false);
  const leavePage = useLeavePageDialog(changed, subject);
  // A save that lands while the question is open closes the form; the question must not wait for the next one.
  if (asking && !changed) setAsking(false);
  return {
    close: () => (changed ? setAsking(true) : onClose()),
    dialog: (
      <>
        {leavePage}
        <AlertDialog open={asking} onOpenChange={setAsking}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Discard your changes?</AlertDialogTitle>
              <AlertDialogDescription>{subject} has changes that are not saved.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep editing</AlertDialogCancel>
              <AlertDialogAction onClick={onClose}>Discard changes</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    ),
  };
}
