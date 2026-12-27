"use client";

import { ColumnDef } from "@tanstack/react-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MemberAccessDialog } from "@/components/members/MemberAccessDialog";
import { nobodyLeftTexts, OffCallWarning } from "@/components/members/off-call-warning";
import { useOffCallPreview, type OffCall } from "@/hooks/use-on-call";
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
  UserMinus,
  Crown,
  Shield,
  User,
  Eye,
  Edit3,
  Mail,
  XCircle,
  FolderOpen,
  MoreHorizontal,
} from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  TableBadge,
  type TableBadgeTone,
  TABLE_BADGE_BASE_CLASS,
  TABLE_BADGE_COMPACT_CLASS,
} from "@/components/ui/table-badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "sonner";
import { DateCell } from "@/components/ui/table-cells";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import React, { useState } from "react";
import { DataTableColumnHeader } from "@/components/tests/data-table-column-header";
import { UUIDField } from "@/components/ui/uuid-field";
import { UserCell } from "@/components/ui/user-cell";
import { ACTION_ICON } from "@/lib/action-icons";

export interface OrgMember {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  role:
    | "org_owner"
    | "org_admin"
    | "project_admin"
    | "project_editor"
    | "project_viewer";
  joinedAt: string;
  type: "member";
  projects?: { projectId: string; projectName: string }[];
}

export interface PendingInvitation {
  id: string;
  email: string;
  role: string;
  status: "pending" | "expired" | "rejected";
  expiresAt: string;
  inviterName: string;
  inviterEmail: string;
  type: "invitation";
}

export type MemberOrInvitation = OrgMember | PendingInvitation;

const BADGE_BASE_CLASS = TABLE_BADGE_BASE_CLASS;
const PROJECT_BADGE_CLASS = `${TABLE_BADGE_COMPACT_CLASS} max-w-[120px]`;

const roleBadgeConfig: Record<
  string,
  {
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    tone: TableBadgeTone;
  }
> = {
  org_owner: {
    label: "Org Owner",
    icon: Crown,
    tone: "purple",
  },
  org_admin: {
    label: "Org Admin",
    icon: Shield,
    tone: "info",
  },
  project_admin: {
    label: "Project Admin",
    icon: Shield,
    tone: "warning",
  },
  project_editor: {
    label: "Project Editor",
    icon: User,
    tone: "success",
  },
  project_viewer: {
    label: "Project Viewer",
    icon: Eye,
    tone: "slate",
  },
};

const statusBadgeConfig: Record<string, { label: string; tone: TableBadgeTone }> = {
  active: {
    label: "Active",
    tone: "success",
  },
  pending: {
    label: "Pending",
    tone: "warning",
  },
  expired: {
    label: "Expired",
    tone: "danger",
  },
  rejected: {
    label: "Declined",
    tone: "slate",
  },
};

export const formatRoleLabel = (role: string | null | undefined) => {
  if (!role) {
    return "Unknown Role";
  }

  return role
    .split("_")
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
};

const RoleBadge = ({
  role,
  isInvitation,
}: {
  role: string | null | undefined;
  isInvitation?: boolean;
}) => {
  const normalizedRole = role ?? "";

  if (isInvitation) {
    return (
      <TableBadge tone="warning" className={BADGE_BASE_CLASS}>
        <Mail className="mr-1 h-3.5 w-3.5" />
        {formatRoleLabel(normalizedRole)}
      </TableBadge>
    );
  }

  const config = roleBadgeConfig[normalizedRole] ?? {
    label: formatRoleLabel(normalizedRole),
    icon: User,
    tone: "slate" as const,
  };
  const Icon = config.icon;

  return (
    <TableBadge tone={config.tone} className={BADGE_BASE_CLASS}>
      <Icon className="mr-1 h-3.5 w-3.5" />
      {config.label}
    </TableBadge>
  );
};

const StatusBadge = ({ status }: { status: "active" | PendingInvitation["status"] }) => {
  const config = statusBadgeConfig[status];

  return (
    <TableBadge tone={config.tone} className={BADGE_BASE_CLASS}>
      {config.label}
    </TableBadge>
  );
};

/** Someone else's change can take the last other person away after the warning was shown, so the result of the save counts. */
const nobodyLeftWarning = (offCall: OffCall[] = []) => {
  const empty = offCall.filter((schedule) => schedule.nobodyLeft.length > 0).map((schedule) => `${schedule.name}: ${nobodyLeftTexts(schedule).join(". ")}.`);
  return empty.length ? `${empty.join(" ")} Add someone to the schedule.` : undefined;
};

const handleRemoveMember = async (
  memberId: string,
  memberName: string,
  onUpdate: () => void
) => {
  try {
    const response = await fetch(`/api/organizations/members/${memberId}`, {
      method: "DELETE",
    });

    const data = await response.json();

    if (data.success) {
      toast.success("Member removed successfully");
      const warning = nobodyLeftWarning(data.data?.offCall);
      if (warning) toast.warning(warning);
      onUpdate();
    } else {
      toast.error(data.error || "Failed to remove member");
    }
  } catch (error) {
    console.error("Error removing member:", error);
    toast.error("Failed to remove member");
  }
};

// Component to confirm member removal
const RemoveMemberConfirmDialog = ({
  isOpen,
  onClose,
  onConfirm,
  memberId,
  memberName,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  memberId: string;
  memberName: string;
}) => {
  const offCall = useOffCallPreview(memberId, null, isOpen);
  return (
    <AlertDialog open={isOpen} onOpenChange={onClose}>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove member?</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to remove <strong>{memberName}</strong> from
            the organization? This action cannot be undone and they will lose
            access to all projects and data.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <OffCallWarning name={memberName} schedules={offCall.data} failed={offCall.isError} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            disabled={offCall.isFetching}
            className="bg-red-600 hover:bg-red-700 focus:ring-red-600"
          >
            Remove Member
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

// All roles are now in new RBAC format - no conversion needed

// Member Actions Cell Component
const MemberActionsCell = ({
  member,
  onMemberUpdate,
  projects: initialProjects,
  currentUserId,
  currentUserRole,
}: {
  member: OrgMember;
  onMemberUpdate: () => void;
  projects: { id: string; name: string; description?: string }[];
  currentUserId?: string;
  currentUserRole?: string;
}) => {
  const [showRemoveDialog, setShowRemoveDialog] = useState(false);
  const [showEditDialog, setShowEditDialog] = useState(false);
  const [savingAccess, setSavingAccess] = useState(false);
  const [memberData, setMemberData] = useState<{
    email: string;
    role: string;
    selectedProjects: string[];
  } | null>(null);
  const [projects, setProjects] =
    useState<{ id: string; name: string; description?: string }[]>(
      initialProjects
    );
  const [loadingProjects, setLoadingProjects] = useState(false);

  // Update projects when initialProjects prop changes
  React.useEffect(() => {
    setProjects(initialProjects);
  }, [initialProjects]);

  const fetchProjects = async () => {
    // If projects are already loaded, don't fetch again
    if (projects.length > 0) {
      return projects;
    }

    setLoadingProjects(true);
    try {
      const response = await fetch("/api/projects");
      const data = await response.json();

      if (data.success) {
        const activeProjects = data.data.filter(
          (project: {
            id: string;
            name: string;
            description?: string;
            status: string;
          }) => project.status === "active"
        );
        setProjects(activeProjects);
        return activeProjects;
      } else {
        console.error("Failed to fetch projects:", data.error);
        toast.error("Failed to load projects");
        return [];
      }
    } catch (error) {
      console.error("Error fetching projects:", error);
      toast.error("Failed to load projects");
      return [];
    } finally {
      setLoadingProjects(false);
    }
  };

  const handleRemoveClick = () => {
    setShowRemoveDialog(true);
  };

  const handleConfirmRemove = () => {
    handleRemoveMember(member.id, member.name, onMemberUpdate);
    setShowRemoveDialog(false);
  };

  const handleEditAccess = async () => {
    try {
      // Ensure projects are loaded first
      await fetchProjects();

      // Fetch current member project assignments from projectMembers table
      const response = await fetch(`/api/projects/members/${member.id}`);

      let selectedProjects: string[] = [];

      // Check if response is JSON and successful
      const contentType = response.headers.get("content-type");
      if (
        contentType &&
        contentType.includes("application/json") &&
        response.ok
      ) {
        const data = await response.json();
        if (data.success && data.projects) {
          selectedProjects = data.projects.map(
            (p: { projectId: string }) => p.projectId
          );
        }
      }

      // For project_viewer role, they should have access to all projects automatically
      // But we don't need to set selectedProjects since our dialog handles this
      if (member.role === "project_viewer") {
        selectedProjects = [];
      }

      setMemberData({
        email: member.email,
        role: member.role,
        selectedProjects,
      });
      setShowEditDialog(true);
    } catch (error) {
      console.error("Error fetching member projects:", error);
      // Fallback to default data
      setMemberData({
        email: member.email,
        role: member.role,
        selectedProjects: member.role === "project_viewer" ? [] : [],
      });
      setShowEditDialog(true);
    }
  };

  // Mirrors the server: owners and the viewer's own row are immutable, org admins only editable by owners.
  if (
    member.role === "org_owner" ||
    member.id === currentUserId ||
    (member.role === "org_admin" && currentUserRole !== "org_owner")
  ) {
    return <span className="text-muted-foreground text-sm">None</span>;
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            aria-label={`Open actions for ${member.name}`}
            disabled={loadingProjects}
          >
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={handleEditAccess} disabled={loadingProjects}>
            <Edit3 className={`mr-2 h-3.5 w-3.5 ${ACTION_ICON.edit}`} />
            Edit access
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            onClick={handleRemoveClick}
          >
            <UserMinus className="mr-2 h-3.5 w-3.5" />
            Remove member
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <RemoveMemberConfirmDialog
        isOpen={showRemoveDialog}
        onClose={() => setShowRemoveDialog(false)}
        onConfirm={handleConfirmRemove}
        memberId={member.id}
        memberName={member.name}
      />

      {memberData && (
        <MemberAccessDialog
          open={showEditDialog}
          onOpenChange={setShowEditDialog}
          mode="edit"
          member={{
            id: member.id,
            name: member.name,
            image: member.image,
            email: memberData.email,
            role: memberData.role,
            selectedProjects: memberData.selectedProjects,
          }}
          projects={projects}
          actorRole={currentUserRole}
          isLoading={savingAccess}
          onSubmit={async (updatedData) => {
            setSavingAccess(true);
            try {
              const response = await fetch(
                `/api/organizations/members/${member.id}`,
                {
                  method: "PUT",
                  headers: {
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify({
                    role: updatedData.role,
                    projectAssignments: updatedData.selectedProjects.map(
                      (projectId) => ({
                        projectId,
                        role: updatedData.role,
                      })
                    ),
                  }),
                }
              );

              const data = await response.json();

              if (data.success) {
                onMemberUpdate();
                return {
                  successMessage:
                    data.message || `Updated access for ${member.name}`,
                  warning: nobodyLeftWarning(data.data?.offCall),
                };
              } else {
                throw new Error(data.error || "Failed to update member access");
              }
            } finally {
              setSavingAccess(false);
            }
          }}
        />
      )}
    </>
  );
};

// Component to confirm invitation cancellation
const CancelInvitationConfirmDialog = ({
  isOpen,
  onClose,
  onConfirm,
  email,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  email: string;
}) => {
  return (
    <AlertDialog open={isOpen} onOpenChange={onClose}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel invitation?</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to cancel the invitation for{" "}
            <strong>{email}</strong>? They will no longer be able to accept this
            invitation.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep Invitation</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            className="bg-red-600 hover:bg-red-700 focus:ring-red-600"
          >
            Cancel Invitation
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

// Invitation Actions Cell Component
const InvitationActionsCell = ({
  invitation,
  onMemberUpdate,
}: {
  invitation: PendingInvitation;
  onMemberUpdate: () => void;
}) => {
  const declined = invitation.status === "rejected";
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const [resending, setResending] = useState(false);

  const handleResendInvitation = async () => {
    setResending(true);
    try {
      const response = await fetch(
        `/api/organizations/members/invite/${invitation.id}`,
        { method: "POST" }
      );
      const data = await response.json();

      if (data.success) {
        toast.success(`Invitation resent to ${invitation.email}`);
        onMemberUpdate();
      } else {
        toast.error(data.error || "Failed to resend invitation");
      }
    } catch (error) {
      console.error("Error resending invitation:", error);
      toast.error("Failed to resend invitation");
    } finally {
      setResending(false);
    }
  };

  const handleCancelInvitation = async () => {
    try {
      const response = await fetch(
        `/api/organizations/members/invite/${invitation.id}`,
        { method: "DELETE" }
      );
      const data = await response.json();

      if (data.success) {
        toast.success(declined ? "Invitation removed" : "Invitation cancelled");
        onMemberUpdate();
      } else {
        toast.error(data.error || "Failed to cancel invitation");
      }
    } catch (error) {
      console.error("Error cancelling invitation:", error);
      toast.error("Failed to cancel invitation");
    }
    setShowCancelDialog(false);
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            aria-label={`Open actions for ${invitation.email}`}
            disabled={resending}
          >
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {!declined && (
            <DropdownMenuItem onClick={handleResendInvitation} disabled={resending}>
              <Mail className="mr-2 h-3.5 w-3.5" />
              Resend invitation
            </DropdownMenuItem>
          )}
          {/* A declined invitation is already over, so clearing it from the list needs no confirmation. */}
          <DropdownMenuItem
            variant="destructive"
            onClick={() => declined ? void handleCancelInvitation() : setShowCancelDialog(true)}
          >
            <XCircle className="mr-2 h-3.5 w-3.5" />
            {declined ? "Remove from list" : "Cancel invitation"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <CancelInvitationConfirmDialog
        isOpen={showCancelDialog}
        onClose={() => setShowCancelDialog(false)}
        onConfirm={handleCancelInvitation}
        email={invitation.email}
      />
    </>
  );
};

export const createMemberColumns = (
  onMemberUpdate: () => void,
  projects: { id: string; name: string; description?: string }[] = [],
  currentUserId?: string,
  currentUserRole?: string
): ColumnDef<MemberOrInvitation>[] => [
  {
    accessorKey: "id",
    header: ({ column }) => (
      <DataTableColumnHeader className="pl-1" column={column} title="ID" />
    ),
    cell: ({ row }) => {
      const id = row.getValue("id") as string;
      return (
        <div className="flex items-center h-8">
          <UUIDField
            value={id}
            maxLength={8}
            onCopy={() => toast.success("ID copied to clipboard")}
          />
        </div>
      );
    },
    enableSorting: false,
    enableHiding: false,
  },
  {
    accessorKey: "name",
    meta: { label: "Member", fill: true },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Member" />
    ),
    size: 250,
    cell: ({ row }) => {
      const item = row.original;
      const isInvitation = item.type === "invitation";

      return (
        <div className="flex h-8 min-w-0 items-center text-sm">
          {isInvitation ? (
            <span className="min-w-0 truncate italic text-muted-foreground" title={`Invited by ${(item as PendingInvitation).inviterName}`}>
              Invited by {(item as PendingInvitation).inviterName}
            </span>
          ) : (
            <UserCell
              name={(item as OrgMember).name}
              userId={(item as OrgMember).id}
              email={(item as OrgMember).email}
              image={(item as OrgMember).image}
              className="font-medium"
            />
          )}
        </div>
      );
    },
  },
  {
    accessorKey: "email",
    meta: { fill: true },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Email" />
    ),
    cell: ({ row }) => (
      <TruncatedTextWithTooltip
        text={row.original.email}
        maxWidth="100%"
        className="text-sm text-muted-foreground"
      />
    ),
    filterFn: (row, id, value) => {
      const item = row.original;
      const searchText =
        item.type === "invitation"
          ? (item as PendingInvitation).email
          : `${(item as OrgMember).name} ${(item as OrgMember).email}`;
      return searchText.toLowerCase().includes(value.toLowerCase());
    },
  },
  {
    accessorKey: "role",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Role" />
    ),
    size: 120,
    cell: ({ row }) => {
      const item = row.original;
      const isInvitation = item.type === "invitation";
      const role = isInvitation
        ? (item as PendingInvitation).role
        : (item as OrgMember).role;

      return (
        <div className="flex items-center h-8">
          <RoleBadge role={role} isInvitation={isInvitation} />
        </div>
      );
    },
    filterFn: (row, id, value) => {
      const item = row.original;
      const role =
        item.type === "invitation"
          ? (item as PendingInvitation).role
          : (item as OrgMember).role;
      return value.includes(role);
    },
  },
  {
    id: "status",
    accessorFn: (row) => {
      return row.type === "invitation"
        ? (row as PendingInvitation).status
        : "active";
    },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Status" />
    ),
    size: 120,
    cell: ({ row }) => {
      const item = row.original;
      const status =
        item.type === "invitation"
          ? (item as PendingInvitation).status
          : "active";

      return (
        <div className="flex items-center h-8">
          <StatusBadge
            status={status}
          />
        </div>
      );
    },
    filterFn: (row, id, value) => {
      const item = row.original;
      const status =
        item.type === "invitation"
          ? (item as PendingInvitation).status
          : "active";
      return value.includes(status);
    },
  },
  {
    accessorKey: "joinedAt",
    meta: { label: "Joined" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Joined" />
    ),
    size: 140,
    cell: ({ row }) => {
      const item = row.original;
      return item.type === "invitation" ? (
        <div className="flex items-center gap-1.5" title="Invitation expires">
          <DateCell value={item.expiresAt} className="" />
          <span className="text-xs text-muted-foreground">(expires)</span>
        </div>
      ) : (
        <DateCell value={item.joinedAt} />
      );
    },
  },
  {
    id: "projects",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Projects" />
    ),
    size: 200,
    cell: ({ row }) => {
      const item = row.original;
      const isInvitation = item.type === "invitation";

      if (isInvitation) {
        return (
          <div className="flex items-center h-8">
            <span className="text-muted-foreground text-sm">—</span>
          </div>
        );
      }

      const member = item as OrgMember;
      const memberProjects = member.projects ?? [];

      // Org-level and viewer roles all have access to all projects.
      if (
        member.role === "org_owner" ||
        member.role === "org_admin" ||
        member.role === "project_viewer"
      ) {
        return (
          <div className="flex items-center h-8">
            <Badge
              variant="secondary"
              className={`${BADGE_BASE_CLASS} bg-muted text-foreground`}
            >
              <FolderOpen className="mr-1 h-3.5 w-3.5" />
              All Projects
            </Badge>
          </div>
        );
      }

      if (memberProjects.length === 0) {
        return (
          <div className="flex items-center h-8">
            <span className="text-muted-foreground text-sm">None</span>
          </div>
        );
      }

      // Show up to 2 project badges + count for overflow
      const displayProjects = memberProjects.slice(0, 2);
      const remaining = memberProjects.length - displayProjects.length;

      const trigger = (
        <div className="flex items-center h-8 gap-1">
          {displayProjects.map((project) => (
            <Badge
              key={project.projectId}
              variant="secondary"
              className={`${PROJECT_BADGE_CLASS} bg-muted text-foreground`}
              title={project.projectName}
            >
              <span className="truncate">{project.projectName}</span>
            </Badge>
          ))}
          {remaining > 0 && (
            <Badge
              variant="secondary"
              className={`${BADGE_BASE_CLASS} bg-muted text-muted-foreground`}
            >
              +{remaining}
            </Badge>
          )}
        </div>
      );

      if (remaining <= 0) {
        return trigger;
      }

      return (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>{trigger}</TooltipTrigger>
            <TooltipContent side="top" className="max-w-[420px]">
              <div className="flex flex-wrap gap-1">
                {memberProjects.map((project) => (
                  <Badge
                    key={project.projectId}
                    variant="secondary"
                    className={`${PROJECT_BADGE_CLASS} bg-muted text-foreground`}
                    title={project.projectName}
                  >
                    <span className="truncate">{project.projectName}</span>
                  </Badge>
                ))}
              </div>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      );
    },
  },
  {
    id: "actions",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Actions" />
    ),
    size: 200,
    cell: ({ row }) => {
      const item = row.original;
      const isInvitation = item.type === "invitation";

      if (isInvitation) {
        const inv = item as PendingInvitation;
        return (
          <div className="flex items-center h-8">
            <InvitationActionsCell
              invitation={inv}
              onMemberUpdate={onMemberUpdate}
            />
          </div>
        );
      }

      const member = item as OrgMember;
      return (
        <div className="flex items-center h-8">
          <MemberActionsCell
            member={member}
            onMemberUpdate={onMemberUpdate}
            projects={projects}
            currentUserId={currentUserId}
            currentUserRole={currentUserRole}
          />
        </div>
      );
    },
  },
];
