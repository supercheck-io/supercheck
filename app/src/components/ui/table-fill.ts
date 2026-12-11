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
 * Width share of a list-table column: every data column gets the same width, so columns start at even intervals.
 * Fill columns truncate inside their share (see `fillColumnClass`); other content still sets a column's minimum.
 */
export function fillColumnStyle<TData>(item: {
  column: Column<TData, unknown>;
  getContext: () => { table: Table<TData> };
}): CSSProperties | undefined {
  if (CONTROL_COLUMNS.has(item.column.id)) return undefined;
  const count = item
    .getContext()
    .table.getVisibleLeafColumns()
    .filter((c) => !CONTROL_COLUMNS.has(c.id)).length;
  return { width: `${Math.round(10000 / count) / 100}%` };
}
