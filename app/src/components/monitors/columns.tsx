import type { ColumnDef } from "@tanstack/react-table";
import { DataTableColumnHeader } from "./data-table-column-header";
import { DataTableRowActions } from "./data-table-row-actions";
import type { Monitor } from "./schema";
import { ClockIcon, Wrench } from "lucide-react";
import { TableBadge } from "@/components/ui/table-badge";
import { UUIDField } from "@/components/ui/uuid-field";
import { toast } from "sonner";

import { MonitorStatusIndicator } from "./monitor-status-indicator";
import { HeartbeatStateBadge } from "./heartbeat-state-badge";
import { Last24hCell } from "./last-24h-cell";
import { MissingChecksChip } from "./missing-checks-hint";
import { displayMonitorType, monitorTypes } from "./data";
import { maskUrlPassword } from "@/lib/mask-url-password";
import { heartbeatGraceMinutes, heartbeatSchedule } from "@/lib/heartbeat/state";
import { heartbeatScheduleLabel } from "./heartbeat-format";
import { formatDurationMinutes } from "@/lib/date-utils";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import { createdByColumn } from "@/components/ui/created-by-column";
import { DateCell } from "@/components/ui/table-cells";
import { TagsCell } from "@/components/tests/columns";

// Type definition for the extended meta object used in this table
interface MonitorTableMeta {
  onDeleteMonitor?: (id: string) => void;
  globalFilterColumns?: string[];
  // Include other potential properties from the base TableMeta if needed
}

/** The statuses a monitor row shows: a heartbeat's derived state (late also counts as up), else its stored status. */
function effectiveStatuses(monitor: Monitor, stored: unknown = monitor.status): unknown[] {
  const heartbeat = monitor.type === "heartbeat" ? monitor.heartbeat : undefined;
  if (!heartbeat || stored === "maintenance") return [stored];
  return heartbeat.state === "late" ? ["late", "up"] : [heartbeat.state];
}

function safeHost(target: string | undefined): string | null {
  try {
    return target ? new URL(target).host : null;
  } catch {
    return null;
  }
}

export const columns: ColumnDef<Monitor>[] = [
  {
    accessorKey: "id",
    meta: { label: "Monitor ID" },
    header: ({ column }) => (
      <DataTableColumnHeader
        column={column}
        title="Monitor ID"
      />
    ),
    cell: ({ row }) => {
      const id = row.getValue("id") as string;
      return (
        <div className="w-[90px]">
          <UUIDField
            value={id}
            maxLength={8}
            onCopy={() => toast.success("Monitor ID copied to clipboard")}
          />
        </div>
      );
    },
    enableSorting: false,
  },
  {
    accessorKey: "name",
    meta: { label: "Title", fill: true, fillMinClass: "min-w-44 xl:min-w-24" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Title" />
    ),
    cell: ({ row }) => {
      const name = row.getValue("name") as string;

      return (
        <TruncatedTextWithTooltip
          text={name}
          className="font-medium"
          maxWidth="100%"
        />
      );
    },
  },
  {
    accessorKey: "target",
    meta: { fill: true, fillShare: 14, fillMinClass: "min-w-24 xl:min-w-20" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Target" />
    ),
    cell: ({ row }) => {
      const target = row.getValue("target") as string;
      const legacyUrl = row.original.url as string; // Fallback for legacy data

      // A heartbeat has no target; show its schedule instead ("Every 1 h, grace 10 min").
      // An MCP server URL often carries a long path; the host is what identifies the server.
      const { type, frequencyMinutes, config } = row.original;
      const mcpHost = type === "mcp_server" ? safeHost(target) : null;
      const isHeartbeat = type === "heartbeat";
      // The target of a synthetic monitor is its test's id; its title says more.
      const testTitle = type === "synthetic_test" ? config?.testTitle : undefined;
      const displayValue = isHeartbeat
        ? heartbeatScheduleLabel(frequencyMinutes, heartbeatGraceMinutes({ frequencyMinutes, config }), heartbeatSchedule(config))
        : testTitle ?? mcpHost ?? maskUrlPassword(target || legacyUrl || "—");

      // A schedule is prose, not a URL, so it is set in the body font, which also keeps it from truncating.
      return (
        <TruncatedTextWithTooltip
          text={displayValue}
          className={`block text-sm ${isHeartbeat || testTitle ? "" : "font-mono"}`}
          maxWidth="100%"
        />
      );
    },
  },
  {
    id: "type",
    accessorFn: (row) => displayMonitorType(row),
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Type" />
    ),
    cell: ({ row }) => {
      const type = monitorTypes.find(
        (type) => type.value === row.getValue("type")
      );

      if (!type) {
        return null;
      }

      return (
        <div className="flex items-center w-[150px]">
          {type.icon && <type.icon className={`mr-2 h-5 w-5 ${type.color}`} />}
          <span>{type.label}</span>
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
      const statusValue = row.getValue("status") as
        | "up"
        | "down"
        | "paused"
        | "pending"
        | "maintenance";
      // A heartbeat shows the same derived state as its detail page (Pending settles on the first ping, Late is derived).
      const heartbeat = row.original.type === "heartbeat" ? row.original.heartbeat : undefined;
      const indicator = heartbeat && statusValue !== "maintenance"
        ? <HeartbeatStateBadge state={heartbeat.state} />
        : <MonitorStatusIndicator status={statusValue} monitorId={row.original.id} />;
      // Status stays the real up/down during a window; a wrench chip says alerts are muted. It is icon-only, so
      // the cell never wraps (a taller row would change the fitted page size).
      return (
        <div className="flex items-center gap-1">
          {indicator}
          {row.original.inMaintenance && statusValue !== "maintenance" && (
            <TableBadge
              tone="purple"
              compact
              className="px-1.5"
              role="img"
              aria-label="In maintenance: alerts muted"
              title="In maintenance: alerts muted"
              data-testid="monitor-maintenance-chip"
            >
              <Wrench aria-hidden="true" className="h-3.5 w-3.5" />
            </TableBadge>
          )}
          <MissingChecksChip monitor={row.original} />
        </div>
      );
    },
    // "Maintenance" matches a monitor a window covers now; its status stays the real up/down.
    // A heartbeat is filtered and counted by the state its badge shows (a late one is still up).
    getUniqueValues: (row) => effectiveStatuses(row),
    filterFn: (row, _id, value: string[]) =>
      effectiveStatuses(row.original, row.getValue("status")).some((s) => value.includes(s as string)) ||
      (value.includes("maintenance") && row.original.inMaintenance === true),
  },
  {
    accessorKey: "last24h",
    meta: { label: "Last 24 hours" },
    header: ({ column }) => <DataTableColumnHeader column={column} title="Last 24 hours" />,
    cell: ({ row }) => <Last24hCell monitor={row.original} status={effectiveStatuses(row.original)[0]} />,
    enableSorting: false,
    enableGlobalFilter: false,
  },
  {
    accessorKey: "tags",
    meta: { label: "Tags" },
    header: ({ column }) => <DataTableColumnHeader column={column} title="Tags" />,
    cell: ({ row }) => <TagsCell tags={row.original.tags ?? []} />,
    enableSorting: false,
    // Exact names: tag names are unique in a project, so "api" never matches "api-v2".
    filterFn: (row, _id, value: string[]) => (row.original.tags ?? []).some((tag) => value.includes(tag.name)),
  },
  {
    accessorKey: "frequencyMinutes",
    meta: { label: "Interval" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Interval" />
    ),
    cell: ({ row }) => {
      const frequencyMinutes = row.getValue("frequencyMinutes") as number;

      // Format interval to be readable (i.e. 1 -> 1m, 60 -> 1h)
      const formatted = formatDurationMinutes(frequencyMinutes);

      return (
        <div className="flex items-center w-[80px]">
          <ClockIcon className="mr-2 h-4 w-4 text-muted-foreground" />
          <span>{formatted}</span>
        </div>
      );
    },
  },
  createdByColumn<Monitor>(),
  {
    accessorKey: "createdAt",
    meta: { label: "Created", wideOnly: true },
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
      const meta = table.options.meta as MonitorTableMeta | undefined;
      const onDeleteCallback = meta?.onDeleteMonitor;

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
