"use client";

import { ConnectorTypeLabel } from "@/components/logo/connector-logos";
import { ColumnDef } from "@tanstack/react-table";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import { Button } from "@/components/ui/button";
import { UUIDField } from "@/components/ui/uuid-field";
import { DataTableColumnHeader } from "@/components/ui/data-table-column-header";
import { DateCell } from "@/components/ui/table-cells";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MoreHorizontal } from "lucide-react";
import { type SreConnectorListItem } from "@/actions/sre-connectors";
import { isLiveSearchConnectorType } from "@/lib/sre/connectors/connector-capabilities";

type ConnectorTableMeta = {
  onSearch?: (connector: SreConnectorListItem) => void;
  onValidate?: (connector: SreConnectorListItem) => void;
  onViewJob?: (connector: SreConnectorListItem) => void;
  onRotate?: (connector: SreConnectorListItem) => void;
  onDisable?: (connector: SreConnectorListItem) => void;
  onDelete?: (connector: SreConnectorListItem) => void;
  onManageMcpTools?: (connector: SreConnectorListItem) => void;
  isValidating?: boolean;
  isLoadingJobResult?: boolean;
  isDisabling?: boolean;
};

const statusTones: Record<SreConnectorListItem["status"], TableBadgeTone> = {
  configured: "info",
  valid: "success",
  unreachable: "warning",
  missing_credentials: "warning",
  disabled: "slate",
};

const riskTones: Record<SreConnectorListItem["riskLevel"], TableBadgeTone> = {
  low: "slate",
  medium: "info",
  high: "warning",
  critical: "danger",
};

/** The stored status has no "rejected" value, so a check that refused saved credentials is named from its result. */
export function connectorStatusLabel(connector: Pick<SreConnectorListItem, "status" | "lastValidationStatus">) {
  if (connector.status === "missing_credentials" && connector.lastValidationStatus === "invalid_credentials") return "credentials rejected";
  return connector.status.replace(/_/g, " ");
}

function supportsEvidenceSearch(connector: SreConnectorListItem) {
  return (
    connector.status !== "disabled" &&
    connector.type !== "mcp" &&
    isLiveSearchConnectorType(connector.type)
  );
}

function connectorCapabilityBadge(connectorType: SreConnectorListItem["type"]) {
  if (connectorType === "supercheck_native") {
    return {
      label: "Native",
      tone: "info" as const,
    };
  }

  if (connectorType === "mcp") {
    return { label: "Agent tools", tone: "success" as const };
  }

  return {
    label: "Live search",
    tone: "success" as const,
  };
}

export const columns: ColumnDef<SreConnectorListItem>[] = [
  {
    accessorKey: "id",
    meta: { label: "Connector ID" },
    header: () => "Connector ID",
    cell: ({ row }) => (
      <div className="w-[90px]">
        <UUIDField value={row.original.id} maxLength={8} />
      </div>
    ),
    enableSorting: false,
  },
  {
    accessorKey: "name",
    meta: { label: "Title" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Title" />
    ),
    cell: ({ row }) => {
      const connector = row.original;
      return (
        <TruncatedTextWithTooltip
          text={connector.name}
          maxLength={26}
          maxWidth="200px"
          className="font-medium"
        />
      );
    },
  },
  {
    accessorKey: "type",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Type" />
    ),
    cell: ({ row }) => {
      const connector = row.original;
      const capability = connectorCapabilityBadge(connector.type);
      return (
        <div className="flex min-w-0 flex-nowrap items-center gap-1.5 whitespace-nowrap">
          <ConnectorTypeLabel type={connector.type} />
          <TableBadge tone={capability.tone} compact>
            {capability.label}
          </TableBadge>
        </div>
      );
    },
    filterFn: (row, id, value) => value.includes(row.getValue(id)),
  },
  {
    accessorKey: "executionMode",
    meta: { label: "Execution" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Execution" />
    ),
    cell: ({ row }) => {
      const connector = row.original;
      return (
        <TableBadge
          tone={connector.executionMode === "direct" ? "info" : "purple"}
          compact
        >
          {connector.executionMode === "direct" ? "Direct" : "Private Agent"}
        </TableBadge>
      );
    },
    filterFn: (row, id, value) => value.includes(row.getValue(id)),
  },
  {
    id: "privateAgent",
    meta: { label: "Private agent" },
    accessorFn: (connector) => connector.privateAgent?.name ?? "",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Private agent" />
    ),
    cell: ({ row }) =>
      row.original.privateAgent ? (
        <TruncatedTextWithTooltip
          text={row.original.privateAgent.name}
          maxLength={20}
          maxWidth="160px"
          className="text-sm"
        />
      ) : (
        <span className="text-sm text-muted-foreground">-</span>
      ),
  },
  {
    id: "scope",
    meta: { label: "Service scope" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Service scope" />
    ),
    accessorFn: (connector) => connector.scopedServiceIds.length,
    cell: ({ row }) => {
      const count = row.original.scopedServiceIds.length;
      return (
        <span className="text-sm text-muted-foreground">
          {count === 0
            ? "All services"
            : `${count} service${count === 1 ? "" : "s"}`}
        </span>
      );
    },
  },
  {
    accessorKey: "riskLevel",
    meta: { label: "Risk" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Risk" />
    ),
    cell: ({ row }) => (
      <TableBadge
        tone={riskTones[row.original.riskLevel]}
        compact
        className="capitalize"
      >
        {row.original.riskLevel}
      </TableBadge>
    ),
    filterFn: (row, id, value) => value.includes(row.getValue(id)),
  },
  {
    accessorKey: "status",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Status" />
    ),
    cell: ({ row }) => {
      const connector = row.original;
      return (
        <div className="flex flex-col items-start gap-1">
          <TableBadge
            tone={statusTones[connector.status]}
            compact
            className="capitalize"
          >
            {connectorStatusLabel(connector)}
          </TableBadge>
          {connector.status !== "valid" && connector.lastValidationError && (
            <TruncatedTextWithTooltip
              text={connector.lastValidationError}
              maxLength={40}
              maxWidth="220px"
              className="text-xs text-muted-foreground"
            />
          )}
        </div>
      );
    },
    // Filters on what the badge shows, so "credentials rejected" is its own choice.
    filterFn: (row, _id, value) => value.includes(connectorStatusLabel(row.original).replace(/ /g, "_")),
  },
  {
    accessorKey: "lastValidatedAt",
    meta: { label: "Last validated" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Last validated" />
    ),
    cell: ({ row }) => (
      <DateCell value={row.original.lastValidatedAt} empty="Not validated" />
    ),
  },
  {
    id: "actions",
    cell: ({ row, table }) => {
      const connector = row.original;
      const meta = table.options.meta as ConnectorTableMeta | undefined;
      const {
        onSearch,
        onValidate,
        onViewJob,
        onRotate,
        onDisable,
        onDelete,
        onManageMcpTools,
      } = meta ?? {};

      return (
        <div className="flex items-center justify-end gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                aria-label={`Open actions for ${connector.name}`}
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() => onSearch?.(connector)}
                disabled={!supportsEvidenceSearch(connector)}
              >
                Preview data
              </DropdownMenuItem>
              {connector.type === "mcp" && connector.status !== "disabled" && (
                <DropdownMenuItem onClick={() => onManageMcpTools?.(connector)}>
                  Manage MCP tools
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onClick={() => onValidate?.(connector)}
                disabled={meta?.isValidating}
              >
                Validate connector
              </DropdownMenuItem>
              {connector.latestPrivateAgentJob && (
                <DropdownMenuItem
                  onClick={() => onViewJob?.(connector)}
                  disabled={meta?.isLoadingJobResult}
                >
                  View last job result
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onClick={() => onRotate?.(connector)}
                disabled={meta?.isDisabling || meta?.isValidating}
              >
                Rotate credential
              </DropdownMenuItem>
              {connector.status !== "disabled" && (
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  onClick={() => onDisable?.(connector)}
                >
                  Disable connector
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() => onDelete?.(connector)}
              >
                Delete connector
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      );
    },
  },
];
