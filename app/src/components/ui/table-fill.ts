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

// Row controls (menu, checkbox) keep their natural width and take no share.
const CONTROL_COLUMNS = new Set(["actions", "select"]);

/**
 * Width share of a list-table column. Fill columns split a share that shrinks as the table gains columns (all of it
 * with none beside them, at least 30%); every other data column gets an equal part of the rest, so columns start at
 * even intervals instead of crowding at the right. A column's content still sets its minimum width.
 */
export function fillColumnStyle<TData>(item: {
  column: Column<TData, unknown>;
  getContext: () => { table: Table<TData> };
}): CSSProperties | undefined {
  if (CONTROL_COLUMNS.has(item.column.id)) return undefined;
  const data = item
    .getContext()
    .table.getVisibleLeafColumns()
    .filter((c) => !CONTROL_COLUMNS.has(c.id));
  const fills = data.filter((c) => c.columnDef.meta?.fill).length;
  const others = data.length - fills;
  const fillTotal = fills === 0 ? 0 : others === 0 ? 100 : Math.max(30, 100 - 12 * others);
  const share = item.column.columnDef.meta?.fill ? fillTotal / fills : (100 - fillTotal) / others;
  return { width: `${Math.round(share * 100) / 100}%` };
}
