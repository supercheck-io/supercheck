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

/**
 * Even share of the leftover width for a fill column. Two `width: 100%` columns would hand it all to the first, so
 * each visible fill column gets 100% divided by their count.
 */
export function fillColumnStyle<TData>(item: {
  column: Column<TData, unknown>;
  getContext: () => { table: Table<TData> };
}): CSSProperties | undefined {
  if (!item.column.columnDef.meta?.fill) return undefined;
  const fills = item
    .getContext()
    .table.getVisibleLeafColumns()
    .filter((c) => c.columnDef.meta?.fill).length;
  return { width: `${100 / Math.max(fills, 1)}%` };
}
