import { DataTableColumnHeader } from "@/components/ui/data-table-column-header";
import { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { type SreServiceListItem } from "@/actions/sre-services";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { isSafeEvidenceSourceUri } from "@/lib/sre/evidence-source-uri";
import {
  Archive,
  Copy,
  Eye,
  GitBranch,
  MoreHorizontal,
  Network,
  Pencil,
  Users,
} from "lucide-react";
import { IconTile } from "@/components/sre/incidents/incident-ui";
import { environmentTone, TIER_TONES } from "@/components/sre/services/service-style";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ACTION_ICON } from "@/lib/action-icons";

const tierLabels: Record<SreServiceListItem["tier"], string> = {
  "1": "Tier 1",
  "2": "Tier 2",
  "3": "Tier 3",
  "4": "Tier 4",
};

const statusTones: Record<SreServiceListItem["status"], TableBadgeTone> = {
  active: "success",
  deprecated: "warning",
  merged: "slate",
};

function formatDate(value: Date | string) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(value));
}

export const columns: ColumnDef<SreServiceListItem>[] = [
  {
    accessorKey: "name",
    meta: { fill: true, fillMinClass: "min-w-44" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Title" />
    ),
    cell: ({ row }) => (
      <span className="flex min-w-0 items-center gap-2">
        <IconTile icon={Network} tone="sky" />
        <span className="min-w-0 truncate font-medium" title={row.original.name}>
          {row.original.name}
        </span>
      </span>
    ),
  },
  {
    accessorKey: "environment",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Environment" />
    ),
    cell: ({ row }) =>
      row.original.environment ? (
        <TableBadge tone={environmentTone(row.original.environment)} compact className="whitespace-nowrap">
          {row.original.environment}
        </TableBadge>
      ) : (
        <span>-</span>
      ),
  },
  {
    accessorKey: "description",
    meta: { fill: true },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Description" />
    ),
    cell: ({ row }) => (
      <TruncatedTextWithTooltip
        text={row.original.description || "-"}
        className="text-sm"
        maxWidth="100%"
      />
    ),
  },
  {
    accessorKey: "tier",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Tier" />
    ),
    cell: ({ row }) => {
      const tier = row.getValue("tier") as SreServiceListItem["tier"];
      return <TableBadge tone={TIER_TONES[tier]} compact>{tierLabels[tier]}</TableBadge>;
    },
    filterFn: (row, id, value) => {
      return value.includes(row.getValue(id));
    },
  },
  {
    id: "ownerTeam",
    // The team when set, else the person who owns the service.
    accessorFn: (service) => service.ownerTeam ?? service.ownerName ?? null,
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Owner" />
    ),
    cell: ({ row }) => {
      const owner = row.getValue<string | null>("ownerTeam");
      return (
        <span className="flex max-w-[200px] items-center gap-1.5">
          <Users aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className={owner ? "truncate" : "truncate text-muted-foreground"} title={owner ?? "Unassigned"}>
            {owner ?? "Unassigned"}
          </span>
        </span>
      );
    },
  },
  {
    id: "repo",
    header: () => <span className="whitespace-nowrap">Repository</span>,
    cell: ({ row }) => {
      const repo = row.original.repoUrl;
      return repo && isSafeEvidenceSourceUri(repo) ? (
        <a
          href={repo}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open repository for ${row.original.name}`}
          onClick={(event) => event.stopPropagation()}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm text-xs font-medium text-sky-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-sky-300"
        >
          <GitBranch aria-hidden="true" className="h-3.5 w-3.5" /> Repo
        </a>
      ) : (
        <span>-</span>
      );
    },
  },
  {
    accessorKey: "status",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Status" />
    ),
    cell: ({ row }) => {
      const service = row.original;
      return (
        <TableBadge
          tone={statusTones[service.status]}
          compact
          className="capitalize"
        >
          {service.status}
        </TableBadge>
      );
    },
    filterFn: (row, id, value) => {
      return value.includes(row.getValue(id));
    },
  },
  {
    accessorKey: "incidents30d",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Incidents (30d)" />
    ),
    cell: ({ row }) => {
      // Absent on a row just saved in this session, until the list reloads.
      const count = row.original.incidents30d;
      return (
        <span
          className={count ? "tabular-nums" : "tabular-nums text-muted-foreground"}
          title={count === undefined ? undefined : `${count} in the last 30 days`}
        >
          {count ?? "-"}
        </span>
      );
    },
  },
  {
    accessorKey: "updatedAt",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Updated" />
    ),
    cell: ({ row }) => {
      return (
        <span suppressHydrationWarning>
          {formatDate(row.getValue("updatedAt"))}
        </span>
      );
    },
  },
  {
    id: "actions",
    cell: ({ row, table }) => {
      const service = row.original;
      const meta = table.options.meta as {
        canUpdate?: boolean;
        canArchive?: boolean;
        onEdit: (service: SreServiceListItem) => void;
        onDelete: (service: SreServiceListItem) => void;
      };

      return (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
                className="h-8 w-8"
              aria-label={`Open actions for ${service.name}`}
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem asChild>
              <Link href={`/services/${service.id}`}>
                <Eye className={`mr-2 h-4 w-4 ${ACTION_ICON.open}`} />
                View details
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() =>
                // No clipboard API on plain-HTTP self-hosted instances: say so instead of throwing.
                (navigator.clipboard?.writeText(service.id) ?? Promise.reject(new Error("no clipboard")))
                  .then(() => toast.success("Service ID copied"), () => toast.error("Could not copy the ID"))
              }
            >
              <Copy className={`mr-2 h-4 w-4 ${ACTION_ICON.copy}`} />
              Copy ID
            </DropdownMenuItem>
            {meta?.canUpdate && (
              <DropdownMenuItem onClick={() => meta?.onEdit?.(service)}>
                <Pencil className={`mr-2 h-4 w-4 ${ACTION_ICON.edit}`} />
                Edit service
              </DropdownMenuItem>
            )}
            {meta?.canArchive && service.status !== "deprecated" && (
              <DropdownMenuItem
                variant="destructive"
                onClick={() => meta?.onDelete?.(service)}
              >
                <Archive className="mr-2 h-4 w-4" />
                Archive service
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      );
    },
  },
];
