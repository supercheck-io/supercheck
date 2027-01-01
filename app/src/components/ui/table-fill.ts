import type { CSSProperties } from "react";
import type { Column, Table } from "@tanstack/react-table";

// Row controls (menu, checkbox, Run button) shrink to their content.
const CONTROL_COLUMNS = new Set(["actions", "select", "run"]);
// Audit columns hide below 2xl so the other columns fit without a horizontal scrollbar.
const SECONDARY_COLUMNS = new Set(["createdBy", "createdAt", "triggeredBy"]);

/**
 * List-table width rule (DESIGN.md "List-table widths"). Text columns (`meta.fill`: title, target, description) get a
 * fixed share of the table (20% for one, up to 40% split between several) and truncate inside it: `max-w-0` drops their
 * text from the table's minimum width so the row fits its card, and `min-w-24` keeps 6rem for the text. Every other
 * data column sizes itself and the browser spreads the rest of the width over them.
 * Render fill text with `TruncatedTextWithTooltip` (`maxWidth="100%"`) so clipped values open in full.
 */
export function fillColumnClass<TData>(column: Column<TData, unknown>): string | undefined {
  if (column.columnDef.meta?.fill) return `max-w-0 ${column.columnDef.meta.fillMinClass ?? "min-w-24"}`;
  if (CONTROL_COLUMNS.has(column.id)) return undefined;
  if (!SECONDARY_COLUMNS.has(column.id) || column.columnDef.meta?.keepVisible) return undefined;
  return column.columnDef.meta?.wideOnly ? "hidden min-[1700px]:table-cell" : "hidden 2xl:table-cell";
}

export function fillColumnStyle<TData>(item: {
  column: Column<TData, unknown>;
  getContext: () => { table: Table<TData> };
}): CSSProperties | undefined {
  if (CONTROL_COLUMNS.has(item.column.id)) return { width: "1%" };
  const meta = item.column.columnDef.meta;
  if (!meta?.fill) return undefined;
  if (meta.fillShare) return { width: `${meta.fillShare}%` };
  const fills = item
    .getContext()
    .table.getVisibleLeafColumns()
    .filter((c) => c.columnDef.meta?.fill).length;
  const share = Math.min(20 + 10 * (fills - 1), 40) / fills;
  return { width: `${Math.round(share * 100) / 100}%` };
}
