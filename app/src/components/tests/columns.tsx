import { ColumnDef } from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import { DataTableColumnHeader } from "./data-table-column-header";
import { DataTableRowActions } from "./data-table-row-actions";
import { Test } from "./schema";
import { UUIDField } from "@/components/ui/uuid-field";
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
import { FlakyRateCell } from "./flaky-rate-cell";

// Separate component for title with popover
function TitleWithPopover({ title }: { title: string }) {
  const [isOpen, setIsOpen] = useState(false);

  // Check if text is likely to be truncated (rough estimate)
  const isTruncated = title.length > 40; // Approximate character limit for 280px width

  if (!isTruncated) {
    return (
      <div className="flex space-x-2">
        <span className="font-medium max-w-[280px] truncate">{title}</span>
      </div>
    );
  }

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <div
          className="flex space-x-2 cursor-pointer"
          onMouseEnter={() => setIsOpen(true)}
          onMouseLeave={() => setIsOpen(false)}
        >
          <span className="max-w-[280px] truncate">{title}</span>
        </div>
      </PopoverTrigger>
      <PopoverContent className="flex justify-center items-center w-auto max-w-[500px]">
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{title}</p>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// Separate component for description with popover
function DescriptionWithPopover({
  description,
}: {
  description: string | null;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const displayText = description || "No description provided";
  const isTruncated = displayText.length > 40; // Approximate character limit

  if (!isTruncated) {
    return <div className="max-w-[280px] truncate">{displayText}</div>;
  }

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <div
          className="max-w-[280px] truncate cursor-pointer"
          onMouseEnter={() => setIsOpen(true)}
          onMouseLeave={() => setIsOpen(false)}
        >
          {displayText}
        </div>
      </PopoverTrigger>
      <PopoverContent className="flex justify-center items-center w-auto max-w-[500px]">
        <p className="text-xs text-muted-foreground whitespace-pre-wrap">
          {displayText}
        </p>
      </PopoverContent>
    </Popover>
  );
}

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

  const displayTags = tags.slice(0, 2);
  const remainingCount = tags.length - 2;

  // Only show popover if there are more than 2 tags
  if (tags.length <= 2) {
    return (
      <div className="flex items-center gap-1 min-h-[24px]">
        {tags.map((tag) => (
          <Badge
            key={tag.id}
            variant="secondary"
            className="text-xs whitespace-nowrap flex-shrink-0"
            style={
              tag.color
                ? { backgroundColor: tag.color + "20", color: tag.color }
                : {}
            }
          >
            {tag.name}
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
              className="text-xs whitespace-nowrap flex-shrink-0"
              style={
                tag.color
                  ? { backgroundColor: tag.color + "20", color: tag.color }
                  : {}
              }
            >
              {tag.name}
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
              style={
                tag.color
                  ? { backgroundColor: tag.color + "20", color: tag.color }
                  : {}
              }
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
    meta: { label: "Title" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Title" />
    ),
    cell: ({ row }) => {
      const title = row.getValue("title") as string;

      return <TitleWithPopover title={title} />;
    },
  },
  {
    accessorKey: "description",
    meta: { label: "Description" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Description" />
    ),
    cell: ({ row }) => {
      const description = row.getValue("description") as string | null;

      return <DescriptionWithPopover description={description} />;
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
        <div className="flex items-center w-[120px]">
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
        <div className="flex items-center w-[100px]">
          {priority.icon && (
            <priority.icon className={`mr-2 h-4 w-4 ${priority.color}`} />
          )}
          <span>{priority.label}</span>
        </div>
      );
    },
    filterFn: (row, id, value) => {
      return value.includes(row.getValue(id));
    },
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
      <DataTableColumnHeader column={column} title="Flaky (30d)" />
    ),
    // No data is undefined, which sortUndefined keeps last in either direction.
    accessorFn: (test) =>
      test.flakyWindowRuns ? (test.flakyRuns ?? 0) / test.flakyWindowRuns : undefined,
    sortUndefined: "last",
    cell: ({ row }) => (
      <FlakyRateCell
        runs={row.original.flakyWindowRuns}
        flakyRuns={row.original.flakyRuns ?? 0}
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
