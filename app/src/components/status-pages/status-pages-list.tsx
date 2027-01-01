"use client";

import { ListCapNote, ListErrorState } from "@/components/shared/list-states";
import React, { useState, useEffect, useRef, useSyncExternalStore } from "react";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/shared/page-header";
import { PageHelp } from "@/components/shared/page-help";
import { Button, buttonVariants } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Plus,
  Tally4,
  ExternalLink,
  Settings,
  Trash2,
  Copy,
  MoreVertical,
  Globe,
  CheckCircle2,
  Circle,
  Archive,
} from "lucide-react";
import { toast } from "sonner";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { deleteStatusPage } from "@/actions/delete-status-page";
import { useAccessPaused } from "@/components/subscription-guard";
import { CreateStatusPageForm } from "./create-status-page-form";
import { useProjectContext } from "@/hooks/use-project-context";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import {
  canCreateStatusPages,
  canDeleteStatusPages,
} from "@/lib/rbac/client-permissions";
import {
  formatStatusPageUrlForDisplay,
  getPublicStatusPageUrl,
} from "@/lib/domain-utils";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import {
  useStatusPages,
  getStatusPagesListQueryKey,
  type StatusPagesResponse,
} from "@/hooks/use-status-pages";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { AREA_TEXT, NAV } from "@/lib/nav-areas";
import { ACTION_ICON } from "@/lib/action-icons";
import { cn } from "@/lib/utils";

// GET /api/status-pages returns at most this many rows and the list has no pagination.
const STATUS_PAGES_LIST_CAP = 100;

/**
 * Status page type for display purposes.
 * Uses Pick-style subset of the full DB schema fields that the component actually needs.
 * This is intentionally loose to accept both full DB types and partial form results.
 */
type StatusPage = {
  id: string;
  name: string;
  subdomain: string;
  address?: string | null;
  status: string;
  customDomain: string | null;
  customDomainVerified: boolean | null;
  pageDescription: string | null;
  headline: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  [key: string]: unknown; // Allow extra fields from DB
};

export default function StatusPagesList() {
  const isMounted = useSyncExternalStore(
    () => () => { },
    () => true,
    () => false
  );

  const {
    statusPages: rawStatusPages,
    statusPageDomain,
    isLoading,
    isRestoring,
    error,
    refetch,
  } = useStatusPages();
  const hasData = rawStatusPages !== undefined && rawStatusPages.length >= 0;
  const queryClient = useQueryClient();

  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deletingPage, setDeletingPage] = useState<StatusPage | null>(null);
  const searchParams = useSearchParams();
  const router = useRouter();

  // Get user permissions
  const { currentProject } = useProjectContext();
  const projectId = currentProject?.id ?? null;
  const normalizedRole = normalizeRole(currentProject?.userRole);
  const accessPaused = useAccessPaused();
  const canCreateRole = canCreateStatusPages(normalizedRole);
  const canCreate = !accessPaused && canCreateRole;
  const canDelete = canDeleteStatusPages(normalizedRole);

  // Transform API response to local StatusPage type
  const statusPages: StatusPage[] = (rawStatusPages || []).map((page) => ({
    ...page,
    createdAt: page.createdAt ? new Date(page.createdAt) : null,
    updatedAt: page.updatedAt ? new Date(page.updatedAt) : null,
  }));
  const appUrl = isMounted ? window.location.origin : undefined;

  // Track if we've already processed the create query param to avoid re-opening dialog
  const hasProcessedCreateParam = useRef(false);

  // Closing drops ?create=true and re-arms the guard, so opening the same deep link again reopens the dialog.
  const handleCreateDialogChange = (open: boolean) => {
    setIsCreateDialogOpen(open);
    if (!open) {
      hasProcessedCreateParam.current = false;
      if (searchParams.get("create") === "true") router.replace("/status-pages", { scroll: false });
    }
  };

  useEffect(() => {
    const create = searchParams.get("create");
    // Only process once per mount and if not already processed
    if (create === "true" && canCreate && !hasProcessedCreateParam.current) {
      hasProcessedCreateParam.current = true;
      // Use queueMicrotask to defer state update to avoid synchronous setState in effect
      queueMicrotask(() => {
        setIsCreateDialogOpen(true);
      });
    }
  }, [searchParams, canCreate]);

  /**
   * Handle successful status page creation with optimistic cache update.
   * 
   * PERFORMANCE: Instead of invalidating and refetching (which causes flicker),
   * we optimistically add the new item to the cache immediately.
   * Then invalidate in the background to ensure data consistency.
   */
  const handleCreateSuccess = (newStatusPageResult: {
    id: string;
    name: string;
    subdomain: string;
  address?: string | null;
    status: string;
    headline: string | null;
    pageDescription: string | null;
    createdAt: Date | null;
    updatedAt: Date | null;
    createdByUserId?: string;
  }) => {
    // OPTIMISTIC UPDATE: Add the new status page to cache immediately (no flicker)
    const queryKey = getStatusPagesListQueryKey(projectId);

    // Convert Date objects to ISO strings to match the API response format
    // The cache expects strings for dates, not Date objects
    const newStatusPage = {
      ...newStatusPageResult,
      createdAt: newStatusPageResult.createdAt?.toISOString() ?? null,
      updatedAt: newStatusPageResult.updatedAt?.toISOString() ?? null,
      organizationId: currentProject?.organizationId ?? '',
      projectId: projectId,
    };

    queryClient.setQueryData(queryKey, (oldData: StatusPagesResponse | undefined) => {
      if (!oldData) {
        // If no existing data, create a new response structure
        return {
          data: [newStatusPage],
          statusPageDomain,
          pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
        };
      }

      // Add new item to the beginning of the list
      return {
        ...oldData,
        data: [newStatusPage, ...oldData.data],
        pagination: {
          ...oldData.pagination,
          total: oldData.pagination.total + 1,
        },
      };
    });

    toast.success("Status page created successfully");
    // A page shows nothing without components, so that is where it opens. Leaving the list also closes the dialog.
    router.push(`/status-pages/${newStatusPageResult.id}?tab=components`);

    // Revalidate the active list after the server action completes. The
    // optimistic entry keeps the interaction instant, while the active fetch
    // prevents a stale prefetched page from replacing it until navigation.
    void queryClient.invalidateQueries({
      queryKey,
      refetchType: 'active',
    });
  };

  const handleDeleteClick = (page: StatusPage) => {
    setDeletingPage(page);
    setIsDeleteDialogOpen(true);
  };

  const confirmDelete = async () => {
    if (!deletingPage) return;
    const deletingId = deletingPage.id;
    const queryKey = getStatusPagesListQueryKey(projectId);

    // OPTIMISTIC UPDATE: Remove the item from cache immediately
    // Snapshot previous value for rollback on error
    const previousData = queryClient.getQueryData(queryKey);

    queryClient.setQueryData(queryKey, (oldData: StatusPagesResponse | undefined) => {
      if (!oldData) return oldData;
      return {
        ...oldData,
        data: oldData.data.filter((page) => page.id !== deletingId),
        pagination: {
          ...oldData.pagination,
          total: Math.max(0, oldData.pagination.total - 1),
        },
      };
    });

    // Close dialog immediately for instant UI feedback
    setIsDeleteDialogOpen(false);
    setDeletingPage(null);

    try {
      const result = await deleteStatusPage(deletingId);

      if (result.success) {
        toast.success("Status page deleted successfully");
        // Mark as stale for next navigation/focus
        queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
      } else {
        // ROLLBACK: Restore previous data on failure
        if (previousData) {
          queryClient.setQueryData(queryKey, previousData);
        }
        toast.error("Failed to delete status page", {
          description: result.message,
        });
      }
    } catch (error) {
      // ROLLBACK: Restore previous data on error
      if (previousData) {
        queryClient.setQueryData(queryKey, previousData);
      }
      console.error("Error deleting status page:", error);
      toast.error("Failed to delete status page", {
        description: "An unexpected error occurred",
      });
    }
  };

  const getStatusPagePublicUrl = (page: StatusPage): string => {
    return getPublicStatusPageUrl({
      subdomain: page.subdomain,
      address: page.address,
      customDomain: page.customDomain,
      customDomainVerified: page.customDomainVerified,
      appUrl,
      statusPageDomain,
    });
  };

  const getStatusPagePublicLabel = (page: StatusPage): string => {
    return formatStatusPageUrlForDisplay(getStatusPagePublicUrl(page));
  };

  const handleCopyUrl = async (page: StatusPage) => {
    const url = getStatusPagePublicUrl(page);
    try {
      await navigator.clipboard.writeText(url);
      toast.success("URL copied to clipboard");
    } catch (error) {
      console.error("Failed to copy URL:", error);
      toast.error("Failed to copy URL");
    }
  };

  const getStatusConfig = (status: string) => {
    switch (status) {
      case "published":
        return {
          variant: "default" as const,
          className:
            "bg-success/10 text-success hover:bg-success/10",
          icon: CheckCircle2,
          label: "Published",
        };
      case "draft":
        return {
          variant: "secondary" as const,
          className:
            "bg-muted text-muted-foreground hover:bg-muted",
          icon: Circle,
          label: "Draft",
        };
      case "archived":
        return {
          variant: "outline" as const,
          className:
            "bg-warning/10 text-warning hover:bg-warning/10",
          icon: Archive,
          label: "Archived",
        };
      default:
        return {
          variant: "secondary" as const,
          className:
            "bg-muted text-muted-foreground hover:bg-muted",
          icon: Circle,
          label: status,
        };
    }
  };

  if (!isMounted || isRestoring || (!hasData && isLoading)) {
    return (
      <div className="flex min-h-[400px] items-center justify-center">
        <SupercheckLoading size="md" message="Loading status pages..." />
      </div>
    );
  }

  const createButton = (
    <Button
      onClick={() => setIsCreateDialogOpen(true)}
      disabled={!canCreate}
      data-testid="create-status-page-button"
    >
      <Plus className="h-4 w-4 mr-2" />
      Create status page
    </Button>
  );
  const isEmpty = statusPages.length === 0 && !error;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Status Pages"
        icon={NAV.statusPages.icon}
        tone={NAV.statusPages.tone}
        description="Public pages that tell your users what is working"
        titleAdornment={<PageHelp page="statusPages" />}
        actions={isEmpty ? undefined : createButton}
      />
      <Dialog
        open={isCreateDialogOpen}
        onOpenChange={handleCreateDialogChange}
      >
        <DialogContent
          className="w-[calc(100vw-2rem)] max-h-[90vh] overflow-y-auto sm:max-w-xl"
          onOpenAutoFocus={(event) => {
            // Start on the name field, not the first info button.
            event.preventDefault();
            document.getElementById("name")?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Create Status Page</DialogTitle>
            <DialogDescription>
              Set up a new public status page for your services
            </DialogDescription>
          </DialogHeader>
          <CreateStatusPageForm
            domain={statusPageDomain}
            onSuccess={handleCreateSuccess}
            onCancel={() => handleCreateDialogChange(false)}
          />
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={isDeleteDialogOpen}
        onOpenChange={setIsDeleteDialogOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Status Page</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete &quot;{deletingPage?.name}
              &quot;?
              <br />
              <br />
              <strong>Warning:</strong> This will permanently delete the
              status page, all incidents, components, and subscribers. This
              action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              onClick={() => {
                setIsDeleteDialogOpen(false);
                setDeletingPage(null);
              }}
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              className={buttonVariants({ variant: "destructive" })}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <div>
        <ListCapNote count={statusPages.length} cap={STATUS_PAGES_LIST_CAP} />
        {error && statusPages.length === 0 ? (
          <ListErrorState title="Failed to fetch status pages" error={error} onRetry={() => refetch()} />
        ) : statusPages.length === 0 ? (
          <DashboardEmptyState
            className="min-h-[420px]"
            title="No status pages yet"
            description={
              canCreateRole
                ? "Create your first status page to communicate service status with your users"
                : "Status pages tell your users what is working right now. Ask a project editor or administrator to create one."
            }
            icon={<Tally4 className="h-10 w-10" />}
            action={canCreateRole ? createButton : undefined}
          />
        ) : (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 xl:grid-cols-3 pb-4">
            {statusPages.map((page) => {
              const statusConfig = getStatusConfig(page.status);
              const StatusIcon = statusConfig.icon;
              // Drafts have no public page (it 404s); open the signed-in preview instead.
              const viewUrl =
                page.status === "published"
                  ? getStatusPagePublicUrl(page)
                  : `/status-pages/${page.id}/public`;
              const publicLabel = getStatusPagePublicLabel(page);

              return (
                <Card
                  key={page.id}
                  className="group hover:shadow-lg transition-all duration-200 hover:border-primary/20"
                  data-testid="status-page-card"
                >
                  <div className="p-5">
                    {/* Header with Title and Status */}
                    <div className="flex items-start justify-between gap-3 mb-3">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className="flex items-center justify-center h-10 w-10 rounded-lg bg-primary/10 flex-shrink-0">
                          <Tally4 className={cn("h-5 w-5", AREA_TEXT[NAV.statusPages.tone])} />
                        </div>
                        <div className="min-w-0 flex-1">
                          {/* Two lines before clipping: long names were cut to a few characters next to the badge. */}
                          <h3 className="font-semibold text-base leading-snug line-clamp-2 break-words group-hover:text-primary transition-colors" title={page.name}>
                            {page.name}
                          </h3>
                          <div className="mt-1.5">
                            <Badge
                              variant={statusConfig.variant}
                              className={`${statusConfig.className} text-xs px-2 py-0.5`}
                            >
                              <StatusIcon className="h-3 w-3 mr-1" />
                              {statusConfig.label}
                            </Badge>
                          </div>
                          <p className="text-sm text-muted-foreground truncate mt-1.5" title={page.headline || page.pageDescription || undefined}>
                            {page.headline ||
                              page.pageDescription ||
                              "No description"}
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-8 w-8 p-0"
                              aria-label={`Actions for ${page.name}`}
                            >
                              <MoreVertical className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-48">
                            <DropdownMenuItem asChild>
                              <Link
                                href={`/status-pages/${page.id}`}
                                className="cursor-pointer"
                              >
                                <Settings className={`h-4 w-4 mr-2 ${ACTION_ICON.settings}`} />
                                Manage
                              </Link>
                            </DropdownMenuItem>
                            <DropdownMenuItem asChild>
                              <a
                                href={viewUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="cursor-pointer"
                              >
                                <ExternalLink className={`h-4 w-4 mr-2 ${ACTION_ICON.open}`} />
                                View Page
                              </a>
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => handleCopyUrl(page)}
                              className="cursor-pointer"
                            >
                              <Copy className={`h-4 w-4 mr-2 ${ACTION_ICON.copy}`} />
                              Copy URL
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              onClick={() => handleDeleteClick(page)}
                              disabled={!canDelete}
                              variant="destructive"
                              className="cursor-pointer"
                            >
                              <Trash2 className="h-4 w-4 mr-2" />
                              Delete
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>

                    {/* URL Section */}
                    <div className="flex items-center gap-2 p-2.5 rounded-lg bg-muted/50 mb-3">
                      <Globe className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                      <code className="text-sm text-muted-foreground truncate flex-1 font-mono">
                        {publicLabel}
                      </code>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 w-6 p-0 hover:bg-background"
                        onClick={() => handleCopyUrl(page)}
                        title="Copy URL"
                      >
                        <Copy className={`h-3 w-3 ${ACTION_ICON.copy}`} />
                      </Button>
                    </div>

                    {/* Action Buttons */}
                    <div className="flex gap-2">
                      <Button
                        asChild
                        variant="outline"
                        size="sm"
                        className="flex-1 h-9"
                      >
                        <Link href={`/status-pages/${page.id}`}>
                          <Settings className={`h-4 w-4 mr-1.5 ${ACTION_ICON.settings}`} />
                          Manage
                        </Link>
                      </Button>
                      <Button
                        asChild
                        variant="outline"
                        size="sm"
                        className="flex-1 h-9"
                      >
                        <a
                          href={viewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <ExternalLink className={`h-4 w-4 mr-1.5 ${ACTION_ICON.open}`} />
                          View
                        </a>
                      </Button>
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
