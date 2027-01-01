"use client";

import type { ColumnDef, Row } from "@tanstack/react-table";
import { useQueryClient } from "@tanstack/react-query";

import { DataTable as GenericDataTable } from "@/components/sre/data-table/data-table";
import { prefetchTestPage } from "@/lib/prefetch-utils";

import { DataTableToolbar } from "./data-table-toolbar";

interface DataTableProps<TData, TValue> {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  isLoading?: boolean;
  onRowClick?: (row: Row<TData>) => void;
  initialSearch?: string;
  meta?: {
    onDeleteTest?: (id: string) => void;
    [key: string]: unknown;
  };
}

export function DataTable<TData, TValue>(props: DataTableProps<TData, TValue>) {
  const queryClient = useQueryClient();

  return (
    <GenericDataTable
      {...props}
      entityLabel="tests"
      // Narrow laptops: closer together, so the columns fit the card without a scrollbar.
      minWidthClassName="min-w-[900px] max-[1400px]:[&_td]:px-1.5 max-[1400px]:[&_th]:px-1.5 max-[1400px]:[&_th_button]:gap-1 max-[1400px]:[&_th_svg]:ml-0"
      initialColumnVisibility={{ id: false, updatedAt: false }}
      meta={{
        globalFilterColumns: [
          "id",
          "title",
          "description",
          "type",
          "priority",
          "tags",
          "createdBy",
        ],
        ...props.meta,
      }}
      renderToolbar={(table) => <DataTableToolbar table={table} />}
      onRowPrefetch={(row) => {
        const id = (row.original as { id?: string }).id;
        if (id) prefetchTestPage(id, queryClient);
      }}
    />
  );
}
