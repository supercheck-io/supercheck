import type { CSSProperties } from "react";
import type { Column, Table } from "@tanstack/react-table";

/**
 * List-table width rule for `meta.fill` columns (DESIGN.md "List-table widths"): `max-w-0` drops their text from
 * the table's minimum width, so the row fits its card instead of scrolling; `min-w-28` keeps the header readable,
 * and below that the table scrolls inside its card. Pair with `fillColumnStyle` on the same th/td.
 * Render the text with `TruncatedTextWithTooltip` (`maxWidth="100%"`) so clipped values open in full.
 */
export function fillColumnClass<TData>(column: Column<TData, unknown>): string | undefined {
  return column.columnDef.meta?.fill ? "max-w-0 min-w-28" : undefined;
}

// Row controls (menu, checkbox, Run button) keep their natural width and take no share.
const CONTROL_COLUMNS = new Set(["actions", "select", "run"]);

/**
 * Width share of a list-table column. Every data column gets one equal share and a fill column two, so columns start
 * at even intervals and the title stays the widest. A column's content still sets its minimum width.
 */
export function fillColumnStyle<TData>(item: {
  column: Column<TData, unknown>;
  getContext: () => { table: Table<TData> };
}): CSSProperties | undefined {
  if (CONTROL_COLUMNS.has(item.column.id)) return undefined;
  const shares = item
    .getContext()
    .table.getVisibleLeafColumns()
    .filter((c) => !CONTROL_COLUMNS.has(c.id))
    .reduce((sum, c) => sum + (c.columnDef.meta?.fill ? 2 : 1), 0);
  const share = (item.column.columnDef.meta?.fill ? 2 : 1) / shares;
  return { width: `${Math.round(share * 10000) / 100}%` };
}
