import "@tanstack/react-table";

declare module "@tanstack/react-table" {
  interface ColumnMeta<TData extends RowData, TValue> {
    /** Name in the View menu. */
    label?: string;
    /** A text column that shares the width left by the others and truncates, so list tables never scroll sideways on desktop. */
    fill?: boolean;
    /** Percent of the table width for a fill column, in place of the default share. */
    fillShare?: number;
    /** Keep a created/created-by column on screens below 2xl, where those columns hide by default. */
    keepVisible?: boolean;
  }
}
