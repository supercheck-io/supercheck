"use client";

import { ColumnDef } from "@tanstack/react-table";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import { Building, User } from "lucide-react";
import { toast } from "sonner";
import { DateCell } from "@/components/ui/table-cells";
import { DataTableColumnHeader } from "@/components/tests/data-table-column-header";
import { UUIDField } from "@/components/ui/uuid-field";
import { TableBadge } from "@/components/ui/table-badge";
import { RowActionsMenu } from "@/components/status-pages/row-actions-menu";
import { NAV } from "@/lib/nav-areas";
import { IconTile } from "@/components/sre/incidents/incident-ui";

export interface AdminOrganization {
  id: string;
  name: string;
  slug?: string;
  ownerEmail?: string;
  memberCount?: number;
  projectCount?: number;
  createdAt: string;
  deletionRequestedAt?: string | null;
  deletionPurgeAfter?: string | null;
  onCallEnabledAt?: string | null;
}

export const createOrgColumns = (onToggleOnCall: (organization: AdminOrganization) => void): ColumnDef<AdminOrganization>[] => [
  {
    accessorKey: "id",
    header: ({ column }) => (
      <DataTableColumnHeader className="pl-1" column={column} title="Org ID" />
    ),
    cell: ({ row }) => {
      const id = row.getValue("id") as string;
      return (
        <div className="flex items-center h-8">
          <UUIDField
            value={id}
            maxLength={8}
            onCopy={() => toast.success("Organization ID copied to clipboard")}
          />
        </div>
      );
    },
    enableSorting: false,
    enableHiding: false,
  },
  {
    accessorKey: "name",
    meta: { fill: true },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Name" />
    ),
    cell: ({ row }) => (
      <div className="flex h-8 min-w-0 items-center gap-2.5 font-medium">
        <IconTile icon={Building} tone="indigo" className="size-8 shrink-0 rounded-lg [&_svg]:size-4" />
        <TruncatedTextWithTooltip text={row.getValue("name") as string} className="min-w-0" maxWidth="100%" />
        {row.original.onCallEnabledAt && <TableBadge tone="info" compact>On-call</TableBadge>}
      </div>
    ),
  },
  {
    accessorKey: "ownerEmail",
    meta: { label: "Owner", fill: true },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Owner" />
    ),
    cell: ({ row }) => {
      const ownerEmail = row.getValue("ownerEmail") as string;
      return (
        <div className="flex min-w-0 items-center h-8">
          <User className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
          {ownerEmail ? (
            <TruncatedTextWithTooltip text={ownerEmail} className="min-w-0 text-sm" maxWidth="100%" />
          ) : (
            <span className="min-w-0 truncate text-muted-foreground text-sm">No owner</span>
          )}
        </div>
      );
    },
  },
  {
    accessorKey: "memberCount",
    meta: { label: "Members" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Members" />
    ),
    cell: ({ row }) => {
      const count = row.getValue("memberCount") as number;
      return (
        <div className="flex items-center h-8">
          {count !== undefined && count !== null ? (
              <TableBadge tone="info">{count}</TableBadge>
          ) : (
            <span className="text-muted-foreground text-sm">—</span>
          )}
        </div>
      );
    },
  },
  {
    accessorKey: "projectCount",
    meta: { label: "Projects" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Projects" />
    ),
    cell: ({ row }) => {
      const count = row.getValue("projectCount") as number;
      return (
        <div className="flex items-center h-8">
          {count !== undefined && count !== null ? (
              <TableBadge tone="success">{count}</TableBadge>
          ) : (
            <span className="text-muted-foreground text-sm">—</span>
          )}
        </div>
      );
    },
  },
  {
    accessorKey: "createdAt",
    meta: { label: "Created" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Created" />
    ),
    cell: ({ row }) => <DateCell value={row.getValue("createdAt") as string} />,
  },
  {
    id: "actions",
    header: () => <span className="sr-only">Actions</span>,
    enableSorting: false,
    enableHiding: false,
    cell: ({ row }) => (
      <div className="flex justify-end">
        <RowActionsMenu
          label={`Actions for ${row.original.name}`}
          actions={[{ label: row.original.onCallEnabledAt ? "Turn off on-call (beta)" : "Turn on on-call (beta)", icon: NAV.onCall.icon, tone: "settings", onSelect: () => onToggleOnCall(row.original) }]}
        />
      </div>
    ),
  },
];
