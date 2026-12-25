"use client";

import { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import type { AlertDeliveryAttempt } from "@/db/schema";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import { DateCell } from "@/components/ui/table-cells";
import { DataTableColumnHeader } from "./data-table-column-header";
import { DataTableRowActions } from "./data-table-row-actions";
import { AlertHistory } from "./schema";
import { UUIDField } from "@/components/ui/uuid-field";
import { toast } from "sonner";
import { ChannelTypeIcon } from "./channel-icon";
import { getAlertTypeLabel, getNotificationProviderConfig, PAGING_SERVICE_NAMES } from "./data";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import { OpenIncidentCell, isEscalatableAlert } from "./open-incident-cell";
import { WARNING_KINDS, isWarningKind } from "@/lib/alerts/warning-kinds";

const statusTones: Record<string, TableBadgeTone> = {
  sent: "success",
  failed: "danger",
  pending: "warning",
};

const typeTones: Record<string, TableBadgeTone> = {
  job_failed: "danger",
  job_success: "success",
  job_timeout: "warning",
  monitor_failure: "danger",
  monitor_recovery: "success",
  ssl_expiring: "warning",
  ssl_renewed: "success",
  monitor_warning: "warning",
};

/** Registry label of a warning's kind ("Ping is late"), from delivery_metadata.warning.kind. */
export function warningKindLabel(alert: AlertHistory): string | null {
  const kind = (alert.metadata?.warning as { kind?: unknown } | undefined)?.kind;
  return typeof kind === "string" && isWarningKind(kind) ? WARNING_KINDS[kind].label : null;
}

/** Provider key for the Provider column, its filter and search: the paging preset of a webhook channel, else the channel type. */
export function alertProviderKey(alert: AlertHistory): string {
  const preset = alert.notificationProvider === "webhook" ? alert.metadata?.provider?.preset : undefined;
  return typeof preset === "string" && PAGING_SERVICE_NAMES[preset] ? preset : alert.notificationProvider;
}

// Separate component for notification provider cell to fix React hooks issue
// Displays provider as plain text with icon (consistent with Notification Channels tab)
const NotificationProviderCell = ({
  provider,
}: {
  provider: string | object | null | undefined;
}) => {
  // Handle null/undefined provider
  if (!provider) {
    return <div className="text-muted-foreground text-sm">No provider</div>;
  }

  // Handle case where provider is an object or not a string
  let providerString: string;
  if (typeof provider === "string") {
    providerString = provider;
  } else if (typeof provider === "object" && provider !== null) {
    // If it's an object, try to extract a string representation
    providerString = JSON.stringify(provider);
  } else {
    providerString = String(provider);
  }

  // Get the first provider (alerts are sent to one provider at a time)
  const providerType = providerString.split(",")[0]?.trim();

  if (!providerType) {
    return <div className="text-muted-foreground text-sm">No provider</div>;
  }

  const config = getNotificationProviderConfig(providerType);
  const IconComponent = config.icon;

  return (
    <div className="flex items-center space-x-2">
      {PAGING_SERVICE_NAMES[providerType] ? (
        <ChannelTypeIcon type="webhook" presetId={providerType} />
      ) : (
        <IconComponent className={`h-4 w-4 ${config.color}`} />
      )}
      <span>{config.label}</span>
    </div>
  );
};

type DeliveryAttempt = AlertDeliveryAttempt;

/** The worker's per-attempt log for a webhook delivery (max 4), if the row has one. */
export function deliveryAttempts(alert: AlertHistory): DeliveryAttempt[] {
  const log = alert.metadata?.delivery?.attemptLog;
  return Array.isArray(log)
    ? log.filter((entry): entry is DeliveryAttempt => typeof entry === "object" && entry !== null && typeof (entry as DeliveryAttempt).n === "number").slice(0, 4)
    : [];
}

export const columns: ColumnDef<AlertHistory>[] = [
  {
    accessorKey: "id",
    header: ({ column }) => (
      <DataTableColumnHeader
        column={column}
        title="Alert ID"
      />
    ),
    cell: ({ row }) => {
      const id = row.getValue("id") as string;
      return (
        <div className="w-[90px]">
          <UUIDField
            value={id}
            maxLength={8}
            onCopy={() => toast.success("Alert ID copied to clipboard")}
          />
        </div>
      );
    },
    enableSorting: false,
    enableHiding: false,
  },
  {
    accessorKey: "targetName",
    meta: { label: "Title", fill: true },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Title" />
    ),
    cell: ({ row }) => {
      const targetName = row.getValue("targetName") as string;
      return (
        <div className="flex min-w-0 items-center gap-2">
          <TruncatedTextWithTooltip
            text={targetName}
            className="font-medium"
            maxWidth="100%"
          />
          {row.original.targetDeleted && (
            <TableBadge tone="neutral" compact data-testid="alert-target-deleted">
              Deleted {row.original.targetType}
            </TableBadge>
          )}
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
      const type = row.getValue("type") as string;
      return (
        <div className="flex items-center gap-2">
          <TableBadge tone={typeTones[type] ?? "neutral"} compact>
            {getAlertTypeLabel(type)}
          </TableBadge>
          {type === "monitor_warning" && warningKindLabel(row.original) && (
            <span className="truncate text-xs text-muted-foreground" data-testid="alert-warning-kind">
              {warningKindLabel(row.original)}
            </span>
          )}
        </div>
      );
    },
    filterFn: (row, id, value) => {
      return value.includes(row.getValue(id));
    },
  },
  {
    accessorKey: "status",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Status" />
    ),
    cell: ({ row }) => {
      const status = row.getValue("status") as string;
      const badge = (
        <TableBadge tone={statusTones[status] ?? "neutral"} compact className="capitalize">
          {status}
        </TableBadge>
      );
      const attempts = deliveryAttempts(row.original);
      const reason = row.original.metadata?.errorMessage;
      if (attempts.length === 0) {
        if (!reason) return badge;
        return (
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" className="rounded-md" aria-label={`${status}: ${reason}`}>
                {badge}
              </button>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm break-words">{reason}</TooltipContent>
          </Tooltip>
        );
      }
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className="rounded-md" aria-label={`${status}, ${attempts.length} attempt${attempts.length === 1 ? "" : "s"}`} data-testid="delivery-attempts">
              {badge}
            </button>
          </TooltipTrigger>
          <TooltipContent>
            <table className="text-xs">
              <thead>
                <tr><th className="pr-3 text-left font-medium">Attempt</th><th className="pr-3 text-left font-medium">Result</th><th className="text-right font-medium">Time</th></tr>
              </thead>
              <tbody>
                {attempts.map((attempt) => (
                  <tr key={attempt.n}>
                    <td className="pr-3">{attempt.n}</td>
                    <td className="pr-3">{attempt.status !== undefined ? `HTTP ${attempt.status}` : (attempt.error ?? "No response")}</td>
                    <td className="text-right">{attempt.ms} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TooltipContent>
        </Tooltip>
      );
    },
    filterFn: (row, id, value) => {
      return value.includes(row.getValue(id));
    },
  },
  {
    id: "incident",
    accessorFn: (row) => row.incident?.number ?? null,
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Incident" />
    ),
    cell: ({ row }) => {
      const incident = row.original.incident;
      return incident ? (
        <Link href={`/incidents/${incident.id}`} className="text-sm underline-offset-4 hover:underline">
          #{incident.number}
        </Link>
      ) : isEscalatableAlert(row.original) ? (
        <OpenIncidentCell alertHistoryId={row.original.id} targetName={row.original.targetName} />
      ) : (
        <span className="text-sm text-muted-foreground">-</span>
      );
    },
  },
  {
    id: "notificationProvider",
    accessorFn: alertProviderKey,
    meta: { label: "Provider" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Provider" />
    ),
    cell: ({ row }) => {
      const provider = row.getValue("notificationProvider") as string;
      return <NotificationProviderCell provider={provider} />;
    },
    filterFn: (row, id, value: string[]) => {
      const providerString = row.getValue(id) as string;
      if (!providerString || value.length === 0) return true;

      const providers = providerString
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);

      return value.some((filterProvider) =>
        providers.some(
          (provider) => provider.toLowerCase() === filterProvider.toLowerCase()
        )
      );
    },
  },
  {
    accessorKey: "timestamp",
    meta: { label: "Sent At" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Sent At" />
    ),
    cell: ({ row }) => {
      return (
        <DateCell
          value={row.getValue("timestamp") as string}
          empty="Never"
        />
      );
    },
  },
  {
    id: "actions",
    cell: ({ row }) => <DataTableRowActions row={row} />,
  },
];

export type { AlertHistory };
