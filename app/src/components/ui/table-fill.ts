import type { Column } from "@tanstack/react-table";

/**
 * Header and cell class for a `meta.fill` column: `max-w-0` drops its text from the table's minimum width and
 * `w-full` gives it the leftover space (fill columns split it), so the row fits its card instead of scrolling.
 * Render the text with `TruncatedTextWithTooltip` (`maxWidth="100%"`) so clipped values open in full.
 */
export function fillColumnClass<TData>(column: Column<TData, unknown>): string | undefined {
  return column.columnDef.meta?.fill ? "w-full max-w-0" : undefined;
}
