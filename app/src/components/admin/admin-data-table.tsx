import * as React from "react";
import {
  type ColumnDef,
  type ColumnFiltersState,
  type SortingState,
  type VisibilityState,
  type RowSelectionState,
  type Row,
  flexRender,
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  TableMeta,
  type Table as TableType,
} from "@tanstack/react-table";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

import { DataTablePagination } from "@/components/ui/data-table-pagination";
import { UserTableToolbar } from "./user-table-toolbar";
import { cn } from "@/lib/utils";
import { fillColumnClass, fillColumnStyle } from "@/components/ui/table-fill";
import { useFitPagination } from "@/hooks/use-fit-page-size";

interface AdminDataTableProps<TData, TValue> {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  onRowClick?: (row: Row<TData>) => void;
  meta?: {
    [key: string]: unknown;
  };
  toolbar?: React.ComponentType<{ table: TableType<TData> }>;
  title?: string;
  description?: string;
  itemName?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyFilteredTitle?: string;
  emptyFilteredDescription?: string;
  /** Keep the current page when `data` grows (rows streaming in). The page index is still clamped to the row count. */
  keepPageOnDataChange?: boolean;
  /** Extra footer content beside the total. */
  footerExtra?: React.ReactNode;
}

// Define the extended meta type locally
interface ExtendedTableMeta<TData> extends TableMeta<TData> {
  globalFilterColumns?: string[];
  globalFilterFn?: (
    row: Row<unknown>,
    columnId: string,
    filterValue: string,
    table?: unknown
  ) => boolean;
  [key: string]: unknown;
}

// Custom global filter function for admin tables
function adminGlobalFilterFn(
  row: Row<unknown>,
  _columnId: string,
  filterValue: string,
  table: unknown
) {
  if (!filterValue) return true;
  const search = String(filterValue).toLowerCase();

  // Get the column IDs from the table meta or fall back to actual available columns
  const meta = (table as { options?: { meta?: ExtendedTableMeta<unknown> } })
    ?.options?.meta;
  const availableColumns = row.getVisibleCells().map((cell) => cell.column.id);
  const columnsToSearch = meta?.globalFilterColumns || availableColumns;

  return columnsToSearch.some((id: string) => {
    // Only try to access columns that actually exist
    if (!availableColumns.includes(id)) {
      return false;
    }

    try {
      const value = row.getValue(id);
      if (typeof value === "string" || typeof value === "number") {
        return String(value).toLowerCase().includes(search);
      }
      // For objects (like user in audit logs), search in nested properties
      if (typeof value === "object" && value !== null) {
        const objectString = JSON.stringify(value).toLowerCase();
        return objectString.includes(search);
      }
    } catch {
      // Column access failed, skip it
      return false;
    }
    return false;
  });
}

export function AdminDataTable<TData, TValue>({
  columns,
  data,
  onRowClick,
  meta,
  toolbar: ToolbarComponent = UserTableToolbar,
  title,
  description,
  itemName = "items",
  emptyTitle,
  emptyDescription,
  emptyFilteredTitle,
  emptyFilteredDescription,
  keepPageOnDataChange = false,
  footerExtra,
}: AdminDataTableProps<TData, TValue>) {
  const [rowSelection, setRowSelection] = React.useState({});
  const [columnVisibility, setColumnVisibility] =
    React.useState<VisibilityState>({
      updatedAt: false,
    });
  const [columnFilters, setColumnFilters] = React.useState<ColumnFiltersState>(
    []
  );
  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [globalFilter, setGlobalFilter] = React.useState("");
  const [mounted, setMounted] = React.useState(false);
  const { bodyRef, pagination, onPaginationChange } = useFitPagination(data.length);

  // Keeping the page is for rows streaming in. A filter change is a new result set, so start at
  // its first page; otherwise the kept index can point past the last matching page.
  const resetPageForFilterChange = React.useCallback(() => {
    if (keepPageOnDataChange) onPaginationChange((old) => ({ ...old, pageIndex: 0 }));
  }, [keepPageOnDataChange, onPaginationChange]);

  // Set mounted to true after initial render
  React.useEffect(() => {
    const timer = setTimeout(() => {
      setMounted(true);
    }, 0);

    return () => {
      clearTimeout(timer);
      setMounted(false);
    };
  }, []);

  // Safe state setters that only run when component is mounted
  const safeSetRowSelection = React.useCallback(
    (
      updaterOrValue:
        | RowSelectionState
        | ((old: RowSelectionState) => RowSelectionState)
    ) => {
      if (mounted) {
        if (typeof updaterOrValue === "function") {
          setRowSelection(updaterOrValue);
        } else {
          setRowSelection(updaterOrValue);
        }
      }
    },
    [mounted]
  );

  const safeSetSorting = React.useCallback(
    (updaterOrValue: SortingState | ((old: SortingState) => SortingState)) => {
      if (mounted) {
        if (typeof updaterOrValue === "function") {
          setSorting(updaterOrValue);
        } else {
          setSorting(updaterOrValue);
        }
      }
    },
    [mounted]
  );

  const safeSetColumnFilters = React.useCallback(
    (
      updaterOrValue:
        | ColumnFiltersState
        | ((old: ColumnFiltersState) => ColumnFiltersState)
    ) => {
      if (mounted) {
        if (typeof updaterOrValue === "function") {
          setColumnFilters(updaterOrValue);
        } else {
          setColumnFilters(updaterOrValue);
        }
      }
    },
    [mounted]
  );

  const safeSetColumnVisibility = React.useCallback(
    (
      updaterOrValue:
        | VisibilityState
        | ((old: VisibilityState) => VisibilityState)
    ) => {
      if (mounted) {
        if (typeof updaterOrValue === "function") {
          setColumnVisibility(updaterOrValue);
        } else {
          setColumnVisibility(updaterOrValue);
        }
      }
    },
    [mounted]
  );

  const safeSetGlobalFilter = React.useCallback(
    (updaterOrValue: string | ((old: string) => string)) => {
      if (mounted) {
        if (typeof updaterOrValue === "function") {
          setGlobalFilter(updaterOrValue);
        } else {
          setGlobalFilter(updaterOrValue);
        }
      }
    },
    [mounted]
  );

  const table = useReactTable({
    data,
    columns,
    state: mounted
      ? {
          pagination,
          sorting,
          columnVisibility,
          rowSelection,
          columnFilters,
          globalFilter,
        }
      : {
          pagination,
          sorting: [],
          columnVisibility: {},
          rowSelection: {},
          columnFilters: [],
          globalFilter: "",
        },
    onPaginationChange,
    autoResetPageIndex: !keepPageOnDataChange,
    enableRowSelection: true,
    onRowSelectionChange: safeSetRowSelection,
    onSortingChange: safeSetSorting,
    onColumnFiltersChange: (updater) => {
      safeSetColumnFilters(updater);
      resetPageForFilterChange();
    },
    onColumnVisibilityChange: safeSetColumnVisibility,
    onGlobalFilterChange: (updater) => {
      safeSetGlobalFilter(updater);
      resetPageForFilterChange();
    },
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
    globalFilterFn:
      (meta as ExtendedTableMeta<TData>)?.globalFilterFn || adminGlobalFilterFn,
    meta: {
      globalFilterColumns: ["name", "email", "role", "status"],
      ...meta,
    } as ExtendedTableMeta<TData>,
  });

  // Don't render the table until the component is mounted
  if (!mounted) {
    return null;
  }

  const hasActiveFilters =
    table.getState().columnFilters.length > 0 ||
    Boolean(String(table.getState().globalFilter ?? "").trim());

  const resolvedEmptyTitle = hasActiveFilters
    ? emptyFilteredTitle ?? `No matching ${itemName}`
    : emptyTitle ?? `No ${itemName} yet`;

  const resolvedEmptyDescription = hasActiveFilters
    ? emptyFilteredDescription ?? "Try adjusting your search or filters."
    : emptyDescription ?? `When available, ${itemName} will appear here.`;

  return (
    <div className="space-y-4">
      {(title || description) && (
        <div className="flex items-center justify-between">
          <div>
            {title && <h2 className="text-2xl font-semibold">{title}</h2>}
            {description && (
              <p className="text-muted-foreground text-sm">{description}</p>
            )}
          </div>
        </div>
      )}
      <ToolbarComponent table={table} />
      <div className="relative max-w-full overflow-x-auto rounded-t-lg border">
        <Table className="w-full">
          <TableHeader>
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow
                key={headerGroup.id}
                className="hover:bg-transparent border-b"
              >
                {headerGroup.headers.map((header) => (
                  <TableHead key={header.id} className={fillColumnClass(header.column)}
                      style={fillColumnStyle(header)}>
                    {header.isPlaceholder
                      ? null
                      : flexRender(
                          header.column.columnDef.header,
                          header.getContext()
                        )}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody ref={bodyRef}>
            {table.getRowModel().rows?.length ? (
              table.getRowModel().rows.map((row) => (
                <TableRow
                  key={row.id}
                  data-state={row.getIsSelected() && "selected"}
                  className={cn("h-[53px]", onRowClick && "cursor-pointer")}
                  onClick={() => onRowClick?.(row)}
                >
                  {row.getVisibleCells().map((cell) => (
                    <TableCell
                      key={cell.id}
                      style={fillColumnStyle(cell)}
                      className={cn("py-2.5", fillColumnClass(cell.column))}
                    >
                      {flexRender(
                        cell.column.columnDef.cell,
                        cell.getContext()
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell
                  colSpan={Math.max(table.getVisibleLeafColumns().length, 1)}
                  className="py-12"
                >
                  <div className="flex flex-col items-center justify-center space-y-1 text-center">
                    <p className="text-sm font-medium text-foreground">{resolvedEmptyTitle}</p>
                    <p className="text-sm text-muted-foreground">{resolvedEmptyDescription}</p>
                  </div>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      <DataTablePagination table={table} itemName={itemName} totalExtra={footerExtra} />
    </div>
  );
}
