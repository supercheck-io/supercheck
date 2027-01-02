"use client";

import * as React from "react";
import {
  type ColumnDef,
  type ColumnFiltersState,
  type SortingState,
  type VisibilityState,
  type Row,
  type RowSelectionState,
  flexRender,
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  TableMeta,
} from "@tanstack/react-table";
import { Loader2 } from "lucide-react";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableMessageRow,
  TableRow,
} from "@/components/ui/table";

import { DataTablePagination } from "@/components/ui/data-table-pagination";
import { useFitPagination } from "@/hooks/use-fit-page-size";
import { useKeptFilters } from "@/hooks/use-kept-filters";
import { DataTableToolbar } from "./data-table-toolbar";
import { openRowOnKey } from "@/components/sre/data-table/data-table";
import { DataTableSkeleton } from "@/components/ui/data-table-skeleton";
import { cn } from "@/lib/utils";
import { fillColumnClass, fillColumnStyle } from "@/components/ui/table-fill";
import { useQueryClient } from "@tanstack/react-query";
import { prefetchMonitorPage } from "@/lib/prefetch-utils";

interface DataTableProps<TData, TValue> {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  isLoading?: boolean;
  onRowClick?: (row: Row<TData>) => void;
  meta?: {
    onDeleteMonitor?: (id: string) => void;
    [key: string]: unknown;
  };
  hideToolbar?: boolean;
  hidePagination?: boolean;
  pageSize?: number;
  /** Text the search field starts with. */
  initialSearch?: string;
}

// Define the extended meta type locally
interface ExtendedTableMeta<TData> extends TableMeta<TData> {
  globalFilterColumns?: string[];
  onDeleteMonitor?: (id: string) => void;
}

export function DataTable<TData, TValue>({
  columns,
  data,
  isLoading,
  onRowClick,
  meta,
  hideToolbar = false,
  hidePagination = false,
  pageSize,
  initialSearch = "",
}: DataTableProps<TData, TValue>) {
  const [mounted, setMounted] = React.useState(false);
  const { bodyRef, pagination, onPaginationChange } = useFitPagination(data.length, pageSize);
  const [rowSelection, setRowSelection] = React.useState({});
  const [columnVisibility, setColumnVisibility] = React.useState<VisibilityState>({
    id: false,
    updatedAt: false,
  });
  const { search: globalFilter, setSearch: setGlobalFilter, columns: columnFilters, setColumns: setColumnFilters, sorting, setSorting } =
    useKeptFilters(true, { search: initialSearch, columns: [], sorting: [] });

  const queryClient = useQueryClient();

  // Track hover timers for debouncing
  const hoverTimersRef = React.useRef<Map<string, NodeJS.Timeout>>(new Map());

  // Set mounted to true after initial render
  React.useEffect(() => {
    setMounted(true);

    // Copy ref value to local variable for cleanup
    const hoverTimers = hoverTimersRef.current;

    return () => {
      setMounted(false);
      // Clear all hover timers on unmount
      hoverTimers.forEach(t => clearTimeout(t));
      hoverTimers.clear();
    };
  }, []);

  // Safe state setters that only run when component is mounted
  const safeSetRowSelection = React.useCallback((value: RowSelectionState | ((old: RowSelectionState) => RowSelectionState)) => {
    if (mounted) {
      setRowSelection(value);
    }
  }, [mounted]);

  const safeSetSorting = React.useCallback((value: SortingState | ((old: SortingState) => SortingState)) => {
    if (mounted) {
      setSorting(value);
    }
  }, [mounted, setSorting]);

  const safeSetColumnFilters = React.useCallback((value: ColumnFiltersState | ((old: ColumnFiltersState) => ColumnFiltersState)) => {
    if (mounted) {
      setColumnFilters(value);
    }
  }, [mounted, setColumnFilters]);

  const safeSetColumnVisibility = React.useCallback((value: VisibilityState | ((old: VisibilityState) => VisibilityState)) => {
    if (mounted) {
      setColumnVisibility(value);
    }
  }, [mounted]);

  const safeSetGlobalFilter = React.useCallback((value: string | ((old: string) => string)) => {
    if (mounted) {
      setGlobalFilter(value);
    }
  }, [mounted, setGlobalFilter]);

  const table = useReactTable({
    autoResetPageIndex: false,
    data,
    columns,
    state: {
      pagination,
      sorting,
      columnVisibility,
      rowSelection,
      columnFilters,
      globalFilter,
    },
    enableRowSelection: true,
    onRowSelectionChange: safeSetRowSelection,
    onSortingChange: safeSetSorting,
    onColumnFiltersChange: safeSetColumnFilters,
    onColumnVisibilityChange: safeSetColumnVisibility,
    onGlobalFilterChange: safeSetGlobalFilter,
    onPaginationChange,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
    globalFilterFn: "auto",
    meta: {
      globalFilterColumns: ["id", "name", "target", "type", "status", "createdBy"],
      ...meta,
    } as ExtendedTableMeta<TData>,
  });

  // A new filter or sort starts from the first page.
  React.useEffect(() => {
    if (mounted) table.resetPageIndex(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only filter and sort changes reset, not data refreshes
  }, [columnFilters, globalFilter, sorting]);

  // Keep the reader's page when the list refreshes (it polls); go back only if that page no longer exists.
  const pageCount = table.getPageCount();
  React.useEffect(() => {
    if (mounted && pageCount > 0 && table.getState().pagination.pageIndex >= pageCount) table.resetPageIndex(true);
  }, [pageCount, table, mounted]);



  // Don't render anything until mounted to prevent hydration issues
  if (!mounted) {
    return <DataTableSkeleton columns={5} rows={3} />;
  }

  return (
    <div className="space-y-4">
      {!hideToolbar && <DataTableToolbar table={table} />}
      <div className="rounded-t-lg border relative">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow key={headerGroup.id}>
                {headerGroup.headers.map((header) => {
                  return (
                    <TableHead key={header.id} className={fillColumnClass(header.column)}
                      style={fillColumnStyle(header)}>
                      {header.isPlaceholder
                        ? null
                        : flexRender(
                          header.column.columnDef.header,
                          header.getContext()
                        )}
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody ref={bodyRef}>
            {isLoading ? (
              <TableMessageRow colSpan={columns.length}>
                <div className="flex justify-center items-center space-x-2">
                  <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                  <span className="text-muted-foreground">
                    Loading data...
                  </span>
                </div>
              </TableMessageRow>
            ) : table.getRowModel().rows?.length ? (
              table.getRowModel().rows.map((row) => {
                // Get row ID for prefetch tracking
                const rowId = (row.original as { id?: string })?.id;

                return (
                  <TableRow
                    key={row.id}
                    data-state={row.getIsSelected() && "selected"}
                    className={cn("h-[53px]", onRowClick && "cursor-pointer")}
                    tabIndex={onRowClick ? 0 : undefined}
                    onClick={() => onRowClick?.(row)}
                    onKeyDown={(event) => onRowClick && openRowOnKey(event, () => onRowClick(row))}
                    onMouseEnter={() => {
                      if (rowId && onRowClick) {
                        const existingTimer = hoverTimersRef.current.get(rowId);
                        if (existingTimer) clearTimeout(existingTimer);

                        const timer = setTimeout(() => {
                          prefetchMonitorPage(rowId, queryClient);
                          hoverTimersRef.current.delete(rowId);
                        }, 150);

                        hoverTimersRef.current.set(rowId, timer);
                      }
                    }}
                    onMouseLeave={() => {
                      if (rowId) {
                        const timer = hoverTimersRef.current.get(rowId);
                        if (timer) {
                          clearTimeout(timer);
                          hoverTimersRef.current.delete(rowId);
                        }
                      }
                    }}
                  >
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id} style={fillColumnStyle(cell)} className={cn("py-2.5", fillColumnClass(cell.column))}>
                        {flexRender(
                          cell.column.columnDef.cell,
                          cell.getContext()
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                );
              })
            ) : (
              <TableMessageRow colSpan={columns.length}>
                No results.
              </TableMessageRow>
            )}
          </TableBody>
        </Table>
      </div>
      {!hidePagination && <DataTablePagination table={table} itemName="monitors" />}
    </div>
  );
} 