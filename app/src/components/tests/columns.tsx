import { ColumnDef } from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import { DataTableColumnHeader } from "./data-table-column-header";
import { DataTableRowActions } from "./data-table-row-actions";
import { Test } from "./schema";
import { UUIDField } from "@/components/ui/uuid-field";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import { toast } from "sonner";
import { useState } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

// Type definition for the extended meta object used in this table
interface TestsTableMeta {
  onDeleteTest?: (id: string) => void;
  globalFilterColumns?: string[];
  // Include other potential properties from the base TableMeta if needed
}

import { priorities, types } from "./data";
import { createdByColumn } from "@/components/ui/created-by-column";
import { DateCell } from "@/components/ui/table-cells";
import { FlakyRateCell, FlakyRateInfo } from "./flaky-rate-cell";
import { LastResultCell, lastResultRank } from "./last-result-cell";
import { tagStyle } from "@/lib/tag-style";

// Separate component for tags cell to fix React hooks issue
export const TagsCell = ({
  tags,
}: {
  tags: Array<{ id: string; name: string; color: string | null }>;
}) => {
  const [isOpen, setIsOpen] = useState(false);

  if (!tags || tags.length === 0) {
    return <div className="text-muted-foreground text-sm">No tags</div>;
  }

  // One tag inline keeps the column narrow; the rest open in the popover.
  const displayTags = tags.slice(0, 1);
  const remainingCount = tags.length - 1;

  if (tags.length <= 1) {
    return (
      <div className="flex items-center gap-1 min-h-[24px]">
        {tags.map((tag) => (
          <Badge
            key={tag.id}
            variant="secondary"
            title={tag.name}
            className="text-xs whitespace-nowrap flex-shrink-0 max-[1400px]:max-w-28"
            style={tagStyle(tag.color)}
          >
            <span className="truncate">{tag.name}</span>
          </Badge>
        ))}
      </div>
    );
  }

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex items-center gap-1 min-h-[24px] cursor-pointer bg-transparent p-0"
          onMouseEnter={() => setIsOpen(true)}
          onMouseLeave={() => setIsOpen(false)}
        >
          {displayTags.map((tag) => (
            <Badge
              key={tag.id}
              variant="secondary"
              title={tag.name}
              className="text-xs whitespace-nowrap flex-shrink-0 max-[1400px]:max-w-28"
              style={tagStyle(tag.color)}
            >
              <span className="truncate">{tag.name}</span>
            </Badge>
          ))}
          {remainingCount > 0 && (
            <Badge
              variant="secondary"
              className="text-xs text-muted-foreground whitespace-nowrap flex-shrink-0"
            >
              +{remainingCount}
            </Badge>
          )}
        </button>
      </PopoverTrigger>

      <PopoverContent className="flex justify-center items-center w-auto max-w-[500px]">
        <div className="flex justify-center flex-wrap gap-1">
          {tags.map((tag) => (
            <Badge
              key={tag.id}
              variant="secondary"
              className="text-xs"
              style={tagStyle(tag.color)}
            >
              {tag.name}
            </Badge>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
};

export const columns: ColumnDef<Test>[] = [
  {
    accessorKey: "id",
    meta: { label: "Test ID" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Test ID" />
    ),
    cell: ({ row }) => {
      const id = row.getValue("id") as string;

      return (
        <div className="w-[90px]">
          <UUIDField
            value={id}
            maxLength={8}
            onCopy={() => toast.success("Test ID copied to clipboard")}
          />
        </div>
      );
    },
    enableSorting: false,
  },
  {
    accessorKey: "title",
    meta: { label: "Title", fill: true, fillMinClass: "min-w-44" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Title" />
    ),
    cell: ({ row }) => {
      const title = row.getValue("title") as string;

      return <TruncatedTextWithTooltip text={title} className="font-medium" maxWidth="100%" />;
    },
  },
  {
    accessorKey: "description",
    meta: { label: "Description", fill: true, fillMinClass: "min-w-28" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Description" />
    ),
    cell: ({ row }) => {
      const description = row.getValue("description") as string | null;

      return (
        <TruncatedTextWithTooltip
          text={description || "No description provided"}
          className={description ? undefined : "text-muted-foreground"}
          maxWidth="100%"
        />
      );
    },
  },
  {
    accessorKey: "type",
    meta: { label: "Type" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Type" />
    ),
    cell: ({ row }) => {
      const type = types.find((type) => type.value === row.getValue("type"));

      if (!type) {
        return null;
      }

      const Icon = type.icon;
      const iconProps = type.iconProps ?? {};

      return (
        <div className="flex items-center">
          {Icon && (
            <Icon className={`mr-2 h-4 w-4 ${type.color}`} {...iconProps} />
          )}
          <span>{type.label}</span>
        </div>
      );
    },
    filterFn: (row, id, value) => {
      return value.includes(row.getValue(id));
    },
  },

  {
    accessorKey: "priority",
    meta: { label: "Priority" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Priority" />
    ),
    cell: ({ row }) => {
      const priority = priorities.find(
        (priority) => priority.value === row.getValue("priority")
      );

      if (!priority) {
        return null;
      }

      return (
        <div className="flex items-center">
          {priority.icon && (
            <priority.icon className={`mr-2 h-4 w-4 ${priority.color}`} />
          )}
          <span>{priority.label}</span>
        </div>
      );
    },
    // Listed from low to high.
    sortingFn: (a, b) =>
      priorities.findIndex((p) => p.value === a.original.priority) - priorities.findIndex((p) => p.value === b.original.priority),
    filterFn: (row, id, value) => {
      return value.includes(row.getValue(id));
    },
  },

  {
    id: "lastResult",
    meta: { label: "Last result" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Last result" />
    ),
    accessorFn: (test) => lastResultRank(test.lastResult),
    sortUndefined: "last",
    cell: ({ row }) => <LastResultCell result={row.original.lastResult} />,
  },

  {
    accessorKey: "tags",
    meta: { label: "Tags" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Tags" />
    ),
    cell: ({ row }) => {
      const tags = row.getValue("tags") as Array<{
        id: string;
        name: string;
        color: string | null;
      }>;
      return <TagsCell tags={tags} />;
    },
    filterFn: (row, id, value: string[]) => {
      const tags = row.getValue(id) as Array<{
        id: string;
        name: string;
        color: string | null;
      }>;
      if (!tags || tags.length === 0) return false;
      return value.some((filterTag) =>
        tags.some((tag) =>
          tag.name.toLowerCase().includes(filterTag.toLowerCase())
        )
      );
    },
  },

  createdByColumn<Test>(),
  {
    id: "flaky",
    meta: { label: "Flaky (30d)" },
    header: ({ column }) => (
      <div className="flex items-center gap-0.5">
        <DataTableColumnHeader column={column} title="Flaky" />
        <FlakyRateInfo />
      </div>
    ),
    // No data is undefined, which sortUndefined keeps last in either direction.
    accessorFn: (test) =>
      test.flakyWindowRuns ? (test.flakyRuns ?? 0) / test.flakyWindowRuns : undefined,
    sortUndefined: "last",
    cell: ({ row }) => (
      <FlakyRateCell
        runs={row.original.flakyWindowRuns}
        flakyRuns={row.original.flakyRuns ?? 0}
        type={row.original.type}
      />
    ),
  },
  {
    accessorKey: "createdAt",
    meta: { label: "Created" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Created" />
    ),
    cell: ({ row }) => <DateCell value={row.getValue("createdAt") as Date | string | null} empty="—" />,
  },
  {
    accessorKey: "updatedAt",
    meta: { label: "Updated" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Updated" />
    ),
    cell: ({ row }) => {
      const updatedAt = row.getValue("updatedAt") as Date | string | null;
      // A fresh row has updatedAt equal to createdAt, which is not an edit.
      return <DateCell value={updatedAt !== row.getValue("createdAt") ? updatedAt : null} empty="Not updated" />;
    },
  },
  {
    id: "actions",
    cell: ({ row, table }) => {
      // Explicitly cast table.options.meta to the extended type
      const meta = table.options.meta as TestsTableMeta | undefined;
      const onDeleteCallback = meta?.onDeleteTest;

      return (
        <DataTableRowActions
          row={row}
          onDelete={
            onDeleteCallback
              ? () => onDeleteCallback(row.original.id)
              : undefined
          }
        />
      );
    },
  },
];
