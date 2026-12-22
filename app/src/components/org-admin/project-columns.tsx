"use client";

import { ColumnDef } from "@tanstack/react-table";
import { TYPE_CHIP, typeTone } from "@/lib/type-tones";
import { Button } from "@/components/ui/button";
import { TableBadge } from "@/components/ui/table-badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DateCell } from "@/components/ui/table-cells";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";

import Link from "next/link";
import { BellRing, Edit3, FolderOpen, MapPin, MoreHorizontal, Rocket, RotateCcw, Trash2, Users } from "lucide-react";
import { formatRestoreDeadline } from "./deleted-projects";
import { toast } from "sonner";
import { DataTableColumnHeader } from "@/components/tests/data-table-column-header";
import { UUIDField } from "@/components/ui/uuid-field";
import { UserAvatar } from "@/components/ui/user-cell";
import { ACTION_ICON } from "@/lib/action-icons";

export interface ProjectMember {
  id: string;
  name: string;
  email: string;
  role: string;
  image?: string | null;
}

export interface Project {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  /** Assigned project members plus org owners/admins. */
  membersCount: number;
  members?: ProjectMember[];
  createdAt: string;
  isDefault: boolean;
  /** Soft-deleted and still restorable until `until` (null: no deadline recorded). */
  deleted?: { until: string | null };
}

/** Row actions, passed as table meta so the column defs (and the cells they mount) stay stable across renders. */
export interface ProjectActions {
  onEditProject?: (project: Project) => void;
  canManageProject?: boolean;
  onManageLocations?: (project: Project) => void;
  onManageIncidentPolicy?: (project: Project) => void;
  onDeleteProject?: (project: Project) => void;
  onRestoreProject?: (project: Project) => void;
  restoringIds?: ReadonlySet<string>;
}

export function createProjectColumns(): ColumnDef<Project>[] {
  return [
    {
      accessorKey: "id",
      header: ({ column }) => (
        <DataTableColumnHeader
          className="pl-1"
          column={column}
          title="Project ID"
        />
      ),
      cell: ({ row }) => {
        const id = row.getValue("id") as string;
        return (
          <div className="flex items-center h-8">
            <UUIDField
              value={id}
              maxLength={8}
              onCopy={() => toast.success("Project ID copied to clipboard")}
            />
          </div>
        );
      },
      enableSorting: false,
      enableHiding: false,
    },
    {
      accessorKey: "name",
      meta: { label: "Project", fill: true, fillShare: 30, fillMinClass: "min-w-56" },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Project" />
      ),
      cell: ({ row }) => {
        const project = row.original;

        return (
          <div className="flex h-8 min-w-0 items-center gap-2.5">
            <div className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg ${TYPE_CHIP[typeTone("admin", "project")]}`}>
              <FolderOpen className="h-4 w-4" />
            </div>
            <span className={`min-w-0 truncate text-sm font-medium ${project.deleted ? "text-muted-foreground" : "text-foreground"}`} title={project.name}>
              {project.name}
            </span>
            {project.isDefault && <TableBadge tone="info" compact>Default</TableBadge>}
          </div>
        );
      },
      filterFn: (row, id, value) => {
        const project = row.getValue(id) as string;
        const description = row.original.description || "";
        const searchText = `${project} ${description}`;
        return searchText.toLowerCase().includes(value.toLowerCase());
      },
    },
    {
      accessorKey: "description",
      meta: { fill: true, fillShare: 25 },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Description" />
      ),
      cell: ({ row }) =>
        row.original.description ? (
          <TruncatedTextWithTooltip
            text={row.original.description}
            maxWidth="100%"
            className="text-sm text-muted-foreground"
          />
        ) : (
          <span className="text-sm text-muted-foreground">No description</span>
        ),
    },
    {
      accessorKey: "membersCount",
      meta: { label: "Members" },
      // Also carries the Deleted marker, so it cannot be hidden.
      enableHiding: false,
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Members" />
      ),
      cell: ({ row }) => {
        const project = row.original;
        // A deleted project has no members to show; this column says how long it can be restored, so the name keeps its width.
        if (project.deleted) {
          return (
            <span
              className="flex h-8 min-w-0 items-center gap-1.5"
              title={project.deleted.until ? `Restorable until ${formatRestoreDeadline(project.deleted.until)}, then deleted permanently` : undefined}
            >
              <TableBadge tone="warning" compact>Deleted</TableBadge>
              {project.deleted.until && (
                <span className="truncate whitespace-nowrap text-xs text-muted-foreground">
                  until {new Date(project.deleted.until).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                </span>
              )}
            </span>
          );
        }
        const count = project.membersCount;
        const members = project.members || [];

        // Show up to 3 member avatars, then +X more
        const displayMembers = members.slice(0, 3);
        const remainingCount = Math.max(0, count - displayMembers.length);

        return (
          <div className="flex items-center h-8 gap-2" title="Assigned members plus organization owners and admins">
            <div className="flex items-center">
              {displayMembers.length > 0 ? (
                <>
                  <div className="flex -space-x-2">
                    {displayMembers.map((member, index) => (
                      <span
                        key={member.id}
                        title={member.name}
                        style={{ zIndex: displayMembers.length - index }}
                      >
                        <UserAvatar name={member.name} image={member.image} className="border-2 border-background" />
                      </span>
                    ))}
                    {remainingCount > 0 && (
                      <div
                        className="w-6 h-6 rounded-full bg-gray-100 border-2 border-background flex items-center justify-center text-xs font-medium text-gray-600"
                        title={`+${remainingCount} more member${remainingCount > 1 ? "s" : ""}`}
                      >
                        +{remainingCount}
                      </div>
                    )}
                  </div>
                  <span className="ml-2 text-sm text-muted-foreground">
                    {count.toLocaleString("en-US")} member{count !== 1 ? "s" : ""}
                  </span>
                </>
              ) : (
                <>
                  <Users className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="ml-1 text-sm text-muted-foreground">
                    {count.toLocaleString("en-US")} member{count !== 1 ? "s" : ""}
                  </span>
                </>
              )}
            </div>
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
      cell: ({ row }) => <DateCell value={row.original.createdAt} />,
    },
    {
      id: "actions",
      header: "Actions",
      cell: ({ row, table }) => {
        const project = row.original;
        const { onEditProject, canManageProject, onManageLocations, onManageIncidentPolicy, onDeleteProject, onRestoreProject, restoringIds } =
          (table.options.meta as { projectActions?: ProjectActions } | undefined)?.projectActions ?? {};

        if (project.deleted) {
          if (!onRestoreProject) return null;
          return (
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              aria-label={`Restore ${project.name}`}
              title={project.deleted.until ? `Restorable until ${formatRestoreDeadline(project.deleted.until)}` : undefined}
              disabled={restoringIds?.has(project.id)}
              onClick={() => onRestoreProject(project)}
            >
              <RotateCcw className={`mr-1.5 h-3.5 w-3.5 ${ACTION_ICON.refresh}`} />
              Restore
            </Button>
          );
        }

        if (!canManageProject) {
          return (
            <span className="text-xs text-muted-foreground">View only</span>
          );
        }

        return (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                aria-label={`Open actions for ${project.name}`}
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => onEditProject?.(project)}>
                <Edit3 className={`mr-2 h-3.5 w-3.5 ${ACTION_ICON.edit}`} />
                Edit project
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                <Link href={`/setup?project=${project.id}`}>
                  <Rocket className="mr-2 h-3.5 w-3.5" />
                  Project setup
                </Link>
              </DropdownMenuItem>
              {onManageLocations && (
                <DropdownMenuItem onClick={() => onManageLocations(project)}>
                  <MapPin className="mr-2 h-3.5 w-3.5" />
                  Location restrictions
                </DropdownMenuItem>
              )}
              {onManageIncidentPolicy && (
                <DropdownMenuItem onClick={() => onManageIncidentPolicy(project)}>
                  <BellRing className="mr-2 h-3.5 w-3.5" />
                  Incident notifications
                </DropdownMenuItem>
              )}
              {onDeleteProject && !project.isDefault && (
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => onDeleteProject(project)}
                >
                  <Trash2 className="mr-2 h-3.5 w-3.5" />
                  Delete project
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        );
      },
    },
  ];
}
