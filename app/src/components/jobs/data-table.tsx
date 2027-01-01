"use client";

import type { ColumnDef, Row } from "@tanstack/react-table";
import { useQueryClient } from "@tanstack/react-query";

import { DataTable as GenericDataTable } from "@/components/sre/data-table/data-table";
import { prefetchJobPage } from "@/lib/prefetch-utils";

import { DataTableToolbar } from "./data-table-toolbar";

interface DataTableProps<TData, TValue> {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  isLoading?: boolean;
  onRowClick?: (row: Row<TData>) => void;
  initialSearch?: string;
  meta?: {
    onDeleteJob?: (id: string) => void;
    [key: string]: unknown;
  };
}

export function DataTable<TData, TValue>(props: DataTableProps<TData, TValue>) {
  const queryClient = useQueryClient();

  return (
    <GenericDataTable
      {...props}
      entityLabel="jobs"
      // Description starts hidden (View shows it) so the row actions fit at 1440px with the sidebar open.
      initialColumnVisibility={{ id: false, description: false, createdAt: false, updatedAt: false, createdBy: false }}
      skeletonColumns={6}
      meta={{
        globalFilterColumns: ["id", "name", "description", "status", "createdBy"],
        ...props.meta,
      }}
      renderToolbar={(table) => <DataTableToolbar table={table} />}
      onRowPrefetch={(row) => {
        const id = (row.original as { id?: string }).id;
        if (id) prefetchJobPage(id, queryClient);
      }}
      cellClassName={(cell) =>
        cell.column.id === "run" ? "overflow-visible" : undefined
      }
    />
  );
}
