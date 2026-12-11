import type { CSSProperties } from "react";
import type { Column, Table } from "@tanstack/react-table";

// Row controls (menu, checkbox, Run button) keep their natural width.
const CONTROL_COLUMNS = new Set(["actions", "select", "run"]);

/**
 * List-table width rule (DESIGN.md "List-table widths"). Text columns (`meta.fill`: title, target, description)
 * share the spare width, so they grow and shrink with the table; `max-w-0` drops their text from the table's minimum
 * width so it truncates instead of scrolling, and `min-w-28` keeps the header readable. Every other data column takes
 * its content's width plus the same right gap, so the gaps between columns are even.
 * Render fill text with `TruncatedTextWithTooltip` (`maxWidth="100%"`) so clipped values open in full.
 */
export function fillColumnClass<TData>(column: Column<TData, unknown>): string | undefined {
  if (column.columnDef.meta?.fill) return "max-w-0 min-w-28 pr-8";
  return CONTROL_COLUMNS.has(column.id) ? undefined : "pr-8";
}

/** Fill columns split the spare width equally; other columns size to their content. */
export function fillColumnStyle<TData>(item: {
  column: Column<TData, unknown>;
  getContext: () => { table: Table<TData> };
}): CSSProperties | undefined {
  if (!item.column.columnDef.meta?.fill) return undefined;
  const fills = item
    .getContext()
    .table.getVisibleLeafColumns()
    .filter((c) => c.columnDef.meta?.fill).length;
  return { width: `${Math.round(10000 / fills) / 100}%` };
}
