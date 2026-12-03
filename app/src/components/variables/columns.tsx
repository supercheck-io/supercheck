"use client";

import { type ColumnDef, type Row, type Table } from "@tanstack/react-table";
import { TableBadge } from "@/components/ui/table-badge";
import { TYPE_CHIP, VARIABLE_TYPES, typeText } from "@/lib/type-tones";
import { Button, buttonVariants } from "@/components/ui/button";
import { 
  DropdownMenu, 
  DropdownMenuContent, 
  DropdownMenuItem, 
  DropdownMenuTrigger 
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { 
  MoreHorizontal, 
  Edit, 
  Trash2,
  Eye,
  EyeOff,
  FileText,
  Download,
  type LucideIcon,
} from "lucide-react";
import { Variable } from "./schema";
import { DataTableColumnHeader } from "@/components/ui/data-table-column-header";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { VariableDialog } from "./variable-dialog";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { createdByColumn } from "@/components/ui/created-by-column";
import { DateCell } from "@/components/ui/table-cells";
import { ACTION_ICON } from "@/lib/action-icons";

// Component for value with popover on truncation
function ValueWithPopover({ value, isSecret, isVisible, decryptedValue }: { value?: string; isSecret: boolean; isVisible: boolean; decryptedValue?: string }) {
  const [isOpen, setIsOpen] = useState(false);

  // Handle undefined or null values
  const safeValue = value || "";
  // Use decryptedValue when visible and available, otherwise show masked or plain value
  const displayValue = isSecret && isVisible && decryptedValue
    ? decryptedValue
    : (isSecret && !isVisible ? '*'.repeat(Math.min(safeValue.length || 12, 16)) : safeValue);
  const isTruncated = (displayValue || "").length > 25;

  if (!isTruncated) {
    return (
      <code className="font-mono text-xs bg-muted px-2 py-1 rounded">
        {displayValue}
      </code>
    );
  }

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <code
          className="font-mono text-xs bg-muted px-2 py-1 rounded cursor-pointer max-w-[200px] truncate inline-block"
          onMouseEnter={() => setIsOpen(true)}
          onMouseLeave={() => setIsOpen(false)}
        >
          {displayValue}
        </code>
      </PopoverTrigger>
      <PopoverContent className="w-auto max-w-[400px]">
        <code className="text-xs font-mono whitespace-pre-wrap break-all">
          {displayValue}
        </code>
      </PopoverContent>
    </Popover>
  );
}

// Component for description with popover on truncation
function DescriptionWithPopover({ description }: { description: string | null }) {
  const [isOpen, setIsOpen] = useState(false);
  const displayText = description || "No description";
  const isTruncated = displayText.length > 30;

  if (!isTruncated) {
    return (
      <span className="text-sm text-muted-foreground">
        {displayText}
      </span>
    );
  }

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <span
          className="text-sm text-muted-foreground cursor-pointer max-w-[200px] truncate inline-block"
          onMouseEnter={() => setIsOpen(true)}
          onMouseLeave={() => setIsOpen(false)}
        >
          {displayText}
        </span>
      </PopoverTrigger>
      <PopoverContent className="w-auto max-w-[400px]">
        <p className="text-sm text-muted-foreground whitespace-pre-wrap">
          {displayText}
        </p>
      </PopoverContent>
    </Popover>
  );
}

function VariableActionsCell({ row, table }: { row: Row<Variable>; table: Table<Variable> }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const variable = row.original;
  const meta = table.options.meta as {
    canManage?: boolean;
    canCreateEdit?: boolean;
    canDelete?: boolean;
    canViewSecrets?: boolean;
    onDeleteVariable?: (id: string) => void;
    onEditVariable?: (variable: Variable) => void;
    secretVisibility?: { [key: string]: boolean };
    decryptedValues?: { [key: string]: string };
    onToggleSecretVisibility?: (id: string) => void;
    projectId?: string;
    onSuccess?: () => void;
    editDialogState?: { [key: string]: boolean };
    setEditDialogState?: (id: string, open: boolean) => void;
  };
  const canManage = meta?.canManage || false;
  const canCreateEdit = meta?.canCreateEdit || false;
  const canDelete = meta?.canDelete || false;
  const canViewSecrets = meta?.canViewSecrets || false;
  const variableType = (variable.type as string) || "variable";
  const isSecretBool = variableType === "secret";
  const isFileType = variableType === "file";
  const editDialogOpen = meta?.editDialogState?.[variable.id] || false;
  const decryptedValue = canViewSecrets
    ? meta?.decryptedValues?.[variable.id]
    : undefined;

  // Always show actions dropdown, but disable items based on permissions

  const handleDelete = async () => {
    try {
      // Use project ID from meta (passed from parent component)
      const projectId = meta?.projectId;

      if (!projectId) {
        toast.error("Project context not available. Please refresh the page.");
        return;
      }

      const response = await fetch(`/api/projects/${projectId}/variables/${variable.id}`, {
        method: 'DELETE',
      });

      const data = await response.json();

      if (response.ok && data.success) {
        toast.success("Variable deleted successfully");
        setDeleteOpen(false);
        meta?.onDeleteVariable?.(variable.id);
      } else {
        toast.error(data.error || "Failed to delete variable");
      }
    } catch (error) {
      console.error("Error deleting variable:", error);
      toast.error("Failed to delete variable. Please try again.");
    }
  };

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button ref={triggerRef} variant="ghost" className="h-8 w-8 p-0">
            <span className="sr-only">Open menu</span>
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {isSecretBool && (
            <DropdownMenuItem
              onClick={canViewSecrets ? () => meta?.onToggleSecretVisibility?.(variable.id) : undefined}
              disabled={!canViewSecrets}
              className={!canViewSecrets ? "opacity-50 cursor-not-allowed" : ""}
            >
              {meta?.secretVisibility?.[variable.id] ? (
                <>
                  <EyeOff className="mr-2 h-4 w-4" />
                  Hide Value
                </>
              ) : (
                <>
                  <Eye className="mr-2 h-4 w-4" />
                  Show Value
                </>
              )}
            </DropdownMenuItem>
          )}
          {isFileType && meta?.projectId && (
            <DropdownMenuItem
              onClick={() => {
                window.open(`/api/projects/${meta.projectId}/variables/${variable.id}/download`, '_blank');
              }}
            >
              <Download className={`mr-2 h-4 w-4 ${ACTION_ICON.download}`} />
              Download File
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onClick={(canManage || canCreateEdit) ? () => meta?.setEditDialogState?.(variable.id, true) : undefined}
            disabled={!(canManage || canCreateEdit)}
            className={!(canManage || canCreateEdit) ? "opacity-50 cursor-not-allowed" : ""}
          >
            <Edit className={`mr-2 h-4 w-4 ${ACTION_ICON.edit}`} />
            Edit
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={(e) => {
              e.preventDefault();
              if (!(canManage || canDelete)) return;
              setMenuOpen(false);
              setDeleteOpen(true);
            }}
            disabled={!(canManage || canDelete)}
            variant="destructive"
            className={!(canManage || canDelete) ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}
          >
            <Trash2 className="mr-2 h-4 w-4" />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {(canManage || canDelete) && (
        <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <AlertDialogContent onCloseAutoFocus={(e) => {
                // After a successful delete the row (and trigger) is gone; leave Radix's default then.
                if (!triggerRef.current?.isConnected) return;
                e.preventDefault();
                triggerRef.current.focus();
              }}>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete Variable</AlertDialogTitle>
              <AlertDialogDescription>
                Are you sure you want to delete the variable <strong>{variable.key}</strong>?
                This action cannot be undone and may affect any tests or jobs that use this variable.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={handleDelete}
                className={buttonVariants({ variant: "destructive" })}
              >
                Delete Variable
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {meta?.projectId && (
        <VariableDialog
          open={editDialogOpen}
          onOpenChange={(open) => meta?.setEditDialogState?.(variable.id, open)}
          projectId={meta.projectId}
          variable={variable}
          canViewSecrets={canViewSecrets}
          initialSecretValue={decryptedValue}
          onSuccess={() => {
            meta.onSuccess?.();
            meta?.setEditDialogState?.(variable.id, false);
          }}
        />
      )}
    </>
  );
}

// Same tinted pills as the tests, monitors and services tables.
const TYPE_BADGES: Record<string, { label: string; icon: LucideIcon; className: string }> = Object.fromEntries(
  Object.entries(VARIABLE_TYPES).map(([key, { label, icon, tone }]) => [key, { label, icon, className: TYPE_CHIP[tone] }]),
);

const typeBadgeKey = (type: unknown) =>
  typeof type === "string" && Object.hasOwn(TYPE_BADGES, type) ? type : "variable";

export const columns: ColumnDef<Variable>[] = [
  {
    accessorKey: "key",
    meta: { label: "Name" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Name" />
    ),
    cell: ({ row }) => {
      const key = row.getValue("key") as string;
      return (
        <div className="relative inline-flex items-center">
          <code className="font-mono font-semibold text-xs bg-muted px-2 py-1 rounded">
            {key}
          </code>
          <CopyButton 
            value={key} 
            onCopy={() => toast.success("Variable name copied to clipboard")} 
            className="ml-1 opacity-100"
          />
        </div>
      );
    },
  },
  {
    accessorKey: "type",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Type" />
    ),
    cell: ({ row }) => {
      const config = TYPE_BADGES[typeBadgeKey(row.getValue("type"))];
      const TypeIcon = config.icon;
      return (
        <div className="flex items-center w-[120px]">
          <TableBadge compact className={`gap-1 ${config.className}`}>
            <TypeIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {config.label}
          </TableBadge>
        </div>
      );
    },
    filterFn: (row, id, value) => {
      return value.includes(typeBadgeKey(row.getValue(id)));
    },
  },
  {
    accessorKey: "value",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Value" />
    ),
    cell: ({ row, table }) => {
      const type = (row.original.type as string) || "variable";
      const isSecretBool = type === "secret";
      const value = row.getValue("value") as string;
      const variable = row.original;
      const meta = table.options.meta as {
        secretVisibility?: { [key: string]: boolean };
        decryptedValues?: { [key: string]: string };
      };
      const isVisible = meta?.secretVisibility?.[variable.id] || false;
      const decryptedValue = meta?.decryptedValues?.[variable.id];

      if (type === "file") {
        return (
          <div className="flex items-center gap-1.5">
            <FileText className={`h-4 w-4 shrink-0 ${typeText("variable", "file")}`} />
            <span className="text-sm font-mono truncate max-w-[200px]">{variable.fileName || "file"}</span>
            {variable.fileSize && (
              <span className="text-xs text-muted-foreground">
                ({Number(variable.fileSize) < 1024 ? `${variable.fileSize} B` : Number(variable.fileSize) < 1024 * 1024 ? `${(Number(variable.fileSize) / 1024).toFixed(1)} KB` : `${(Number(variable.fileSize) / (1024 * 1024)).toFixed(1)} MB`})
              </span>
            )}
          </div>
        );
      }

      return (
        <ValueWithPopover
          value={value}
          isSecret={isSecretBool}
          isVisible={isVisible}
          decryptedValue={decryptedValue}
        />
      );
    },
  },
  {
    accessorKey: "description",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Description" />
    ),
    cell: ({ row }) => {
      const description = row.getValue("description") as string | null;
      return <DescriptionWithPopover description={description} />;
    },
  },
  createdByColumn<Variable>(),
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
    cell: ({ row, table }) => <VariableActionsCell row={row} table={table} />,
  },
];
