import "@tanstack/react-table";

declare module "@tanstack/react-table" {
  interface ColumnMeta<TData extends RowData, TValue> {
    /** Name in the View menu. */
    label?: string;
    /** A text column that shares the width left by the others and truncates, so list tables never scroll sideways on desktop. */
    fill?: boolean;
  }
}
