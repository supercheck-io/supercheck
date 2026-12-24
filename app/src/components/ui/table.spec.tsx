import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";

import { Table, TableBody, TableMessageRow } from "./table";

it("spans every column and keeps the message as wide as the visible part of the table", () => {
  render(
    <Table>
      <TableBody>
        <TableMessageRow colSpan={7} className="space-y-1">No results.</TableMessageRow>
      </TableBody>
    </Table>,
  );
  const message = screen.getByText("No results.");
  // 100cqw is the width of the scroll area; `sticky left-0` keeps it there while the table scrolls sideways.
  expect(message).toHaveClass("sticky", "left-0", "w-[100cqw]", "space-y-1");
  expect(message.closest("[data-slot=table-container]")).toHaveClass("has-[[data-slot=table-message]]:@container");
  expect(screen.getByRole("cell")).toHaveAttribute("colspan", "7");
});

it("is the only way a table shows a full-width message", () => {
  const src = join(__dirname, "../..");
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx") && !/\.spec\.tsx$|^emails|^components.ui.table\.tsx$/.test(f));
  const handRolled = files.filter((f) => /<(TableCell|td)\s[^>]*colSpan/.test(readFileSync(join(src, f), "utf8")));
  expect(handRolled).toEqual([]);
});
