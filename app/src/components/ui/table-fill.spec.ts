import type { Column } from "@tanstack/react-table";

import { fillColumnClass } from "./table-fill";

const column = (meta: Record<string, unknown>) => ({ id: "name", columnDef: { meta } }) as unknown as Column<unknown, unknown>;

describe("fillColumnClass", () => {
  it("keeps 6rem for a text column", () => {
    expect(fillColumnClass(column({ fill: true }))).toBe("max-w-0 min-w-24");
  });

  it("keeps the wider minimum of a column that also holds an icon and a badge", () => {
    expect(fillColumnClass(column({ fill: true, fillMinClass: "min-w-56" }))).toBe("max-w-0 min-w-56");
  });
});
