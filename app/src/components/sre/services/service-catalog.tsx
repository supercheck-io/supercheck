"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { Row } from "@tanstack/react-table";
import { Boxes, List, Loader2, Network, Plus, Waypoints } from "lucide-react";
import { toast } from "sonner";

import {
  archiveSreService,
  type SreServiceListItem,
} from "@/actions/sre-services";
import type { SreOnboardingStatus } from "@/actions/sre-onboarding";
import { PageHeader } from "@/components/shared/page-header";
import { PageHelp } from "@/components/shared/page-help";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { ServiceFormDialog } from "@/components/sre/services/service-form-dialog";
import { ServiceMap } from "@/components/sre/services/service-map";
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
import { Button } from "@/components/ui/button";
import { useLinkedSearch } from "@/hooks/use-linked-search";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

import { DataTable } from "@/components/sre/data-table/data-table";
import { columns, type ServiceRow } from "@/components/sre/data-table/services/columns";
import { ServicesToolbar } from "@/components/sre/data-table/services/toolbar";
import { SreSetupGuideDialog } from "@/components/sre/onboarding/sre-setup-guide-dialog";
import type { ServiceHealthState } from "@/lib/command-center/types";
import { NAV } from "@/lib/nav-areas";

// Saves the server payload has not caught up with yet. revalidatePath can remount
// the catalog with a payload rendered before the write, so component state alone
// would lose them. Scoped per project and short-lived so nothing leaks across views.
const UNSYNCED_TTL_MS = 60_000;
const unsyncedSaves = new Map<string, { projectId: string; savedAt: number; service: SreServiceListItem }>();

function pendingSaves(projectId: string | undefined) {
  if (!projectId) return [];
  const now = Date.now();
  const pending: SreServiceListItem[] = [];
  for (const [id, entry] of unsyncedSaves) {
    if (now - entry.savedAt > UNSYNCED_TTL_MS) unsyncedSaves.delete(id);
    else if (entry.projectId === projectId) pending.push(entry.service);
  }
  return pending;
}

const isNewer = (a: SreServiceListItem, b: SreServiceListItem) =>
  new Date(a.updatedAt).getTime() > new Date(b.updatedAt).getTime();

type ServiceCatalogProps = {
  /** Scopes unsynced local saves; omit to disable carrying them across remounts. */
  projectId?: string;
  initialServices: SreServiceListItem[];
  /** State of each service by id; null when it could not be loaded. */
  health?: Record<string, ServiceHealthState> | null;
  loadError: string | null;
  setupStatus?: SreOnboardingStatus | null;
  onSetupChanged?: () => void;
  permissions?: { canCreate: boolean; canUpdate: boolean; canArchive: boolean };
};

const ACTIVE_ONLY = [{ id: "status", value: ["active"] }];

export function ServiceCatalog({
  projectId,
  initialServices,
  health,
  loadError,
  setupStatus = null,
  onSetupChanged,
  permissions = { canCreate: false, canUpdate: false, canArchive: false },
}: ServiceCatalogProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const linkedSearch = useLinkedSearch();
  // The view lives in the URL (`?view=map`) so it survives a reload and the back button.
  const view = searchParams.get("view") === "map" ? "map" : "list";
  const handleViewChange = (value: string) => {
    linkedSearch.done();
    const params = new URLSearchParams(searchParams.toString());
    if (value === "map") params.set("view", "map");
    else params.delete("view");
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  };
  const [localSaves, setLocalSaves] = useState(() => pendingSaves(projectId));
  const services = useMemo(() => {
    const merged = new Map(initialServices.map((service) => [service.id, service]));
    const added: SreServiceListItem[] = [];
    for (const saved of localSaves) {
      const server = merged.get(saved.id);
      if (!server) added.push(saved);
      // A save carries no incident count: keep the server's.
      else if (isNewer(saved, server)) merged.set(saved.id, { ...saved, incidents30d: server.incidents30d });
    }
    return [...added, ...merged.values()];
  }, [initialServices, localSaves]);

  const rows = useMemo<ServiceRow[]>(() => services.map((service) => ({ ...service, health: health && health[service.id] })), [services, health]);

  // The merge above already prefers a caught-up server row; just stop carrying it across remounts.
  useEffect(() => {
    const server = new Map(initialServices.map((service) => [service.id, service]));
    for (const saved of localSaves) {
      const current = server.get(saved.id);
      if (current && !isNewer(saved, current)) unsyncedSaves.delete(saved.id);
    }
  }, [initialServices, localSaves]);
  const [editingService, setEditingService] =
    useState<SreServiceListItem | null>(null);
  const [isFormOpen, setIsFormOpen] = useState(false);

  // the Create menu opens the form with ?create=true, like status pages and variables.
  // The param is dropped when the form closes so the same link opens it again.
  const hasProcessedCreateParam = useRef(false);
  const handleFormOpenChange = (open: boolean) => {
    setIsFormOpen(open);
    if (open) return;
    hasProcessedCreateParam.current = false;
    if (searchParams.get("create") !== "true") return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete("create");
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  };
  useEffect(() => {
    if (searchParams.get("create") === "true" && permissions.canCreate && !hasProcessedCreateParam.current) {
      hasProcessedCreateParam.current = true;
      queueMicrotask(() => {
        setEditingService(null);
        setIsFormOpen(true);
      });
    }
  }, [searchParams, permissions.canCreate]);
  const [archivingService, setArchivingService] =
    useState<SreServiceListItem | null>(null);
  const [isArchiving, startArchiveTransition] = useTransition();

  const handleRowClick = useCallback(
    (row: Row<SreServiceListItem>) => {
      router.push(`/services/${row.original.id}`);
    },
    [router],
  );

  const handleAdd = () => {
    setEditingService(null);
    setIsFormOpen(true);
  };

  // The map reads its own query; remounting it after a save refetches it (refetchOnMount: "always").
  const [mapRevision, setMapRevision] = useState(0);

  const handleSaved = (savedService: SreServiceListItem) => {
    setMapRevision((revision) => revision + 1);
    if (projectId) {
      unsyncedSaves.set(savedService.id, { projectId, savedAt: Date.now(), service: savedService });
    }
    setLocalSaves((current) => [
      savedService,
      ...current.filter((service) => service.id !== savedService.id),
    ]);
    onSetupChanged?.();
  };

  const confirmArchive = () => {
    if (!archivingService) return;

    startArchiveTransition(async () => {
      const result = await archiveSreService({ id: archivingService.id }).catch(() => ({ success: false as const, error: "Could not archive the service. Try again." }));
      if (!result.success) {
        toast.error(result.error);
        return;
      }

      if (result.service) {
        handleSaved(result.service);
      }
      toast.success(result.message);
      setArchivingService(null);
    });
  };

  if (loadError) {
    return (
      <DashboardEmptyState
        className="min-h-[420px]"
        title="Services unavailable"
        description={loadError}
        icon={<Network className="h-10 w-10" />}
      />
    );
  }

  return (
    <Tabs
      value={view}
      onValueChange={handleViewChange}
      className={view === "map" ? "flex min-h-0 min-w-0 flex-1 flex-col gap-4" : "min-w-0 space-y-4"}
    >
      <PageHeader
        title="Services"
        icon={NAV.services.icon}
        tone={NAV.services.tone}
        description="The parts of your product, so incidents show what is affected"
        titleAdornment={<PageHelp page="services" />}
        actions={
          services.length > 0 ? (
            <>
              <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
                <TabsList aria-label="Services view" className="w-full sm:w-auto">
                  <TabsTrigger value="list" className="flex-1 gap-2 sm:flex-none" data-testid="services-view-list">
                    <List className="h-4 w-4" aria-hidden="true" />
                    List
                  </TabsTrigger>
                  <TabsTrigger value="map" className="flex-1 gap-2 sm:flex-none" data-testid="services-view-map">
                    <Waypoints className="h-4 w-4" aria-hidden="true" />
                    Map
                  </TabsTrigger>
                </TabsList>
                {/* On phones the two buttons share one row at equal width. */}
                <div className="flex gap-2 *:flex-1 sm:*:flex-none">
                  {setupStatus && <SreSetupGuideDialog status={setupStatus} />}
                  {permissions.canCreate && (
                    <Button onClick={handleAdd} data-testid="add-service-btn">
                      <Plus className="mr-2 h-4 w-4" />
                      Add service
                    </Button>
                  )}
                </div>
              </div>
            </>
          ) : undefined
        }
      />
      {services.length === 0 ? (
        <DashboardEmptyState
          className="min-h-[420px]"
          title="No services registered"
          description={
            permissions.canCreate
              ? "Add a service, then link its monitors and dependencies to give incidents useful context."
              : "Services are the parts of your product, so incidents show what is affected. Ask a project editor or administrator to add one."
          }
          icon={<Boxes className="h-10 w-10" />}
          action={
            <div className="flex flex-col gap-2 sm:flex-row">
              {setupStatus && <SreSetupGuideDialog status={setupStatus} />}
              {permissions.canCreate && (
                <Button onClick={handleAdd} data-testid="add-service-btn">
                  <Plus className="mr-2 h-4 w-4" />
                  Add service
                </Button>
              )}
            </div>
          }
        />
      ) : view === "map" ? (
        <TabsContent value="map" className="mt-0 flex min-h-0 min-w-0 flex-1 flex-col">
          <ServiceMap key={mapRevision} canUpdate={permissions.canUpdate} />
        </TabsContent>
      ) : (
        <TabsContent value="list" className="mt-0">
          <DataTable
            columns={columns}
            data={rows}
            key={linkedSearch.key}
            initialSearch={linkedSearch.text}
            // Archived services are reachable through the Status filter or a search link, not shown by default.
            initialColumnFilters={linkedSearch.text ? undefined : ACTIVE_ONLY}
            // Ten columns: closer together below 2xl, so they fit the card without a scrollbar.
            minWidthClassName="min-w-[900px] max-2xl:[&_td]:px-1 max-2xl:[&_th]:px-1 max-2xl:[&_th_button]:gap-1 max-2xl:[&_th_button]:pr-0 max-2xl:[&_th_svg]:ml-0"
            onRowClick={handleRowClick}
            renderToolbar={(table) => (
              <ServicesToolbar table={table} />
            )}
            entityLabel="services"
            meta={{
              globalFilterColumns: [
                "id",
                "name",
                "description",
                "ownerTeam",
                "tags",
                "environment",
                "tier",
                "status",
              ],
              canUpdate: permissions.canUpdate,
              canArchive: permissions.canArchive,
              onEdit: (service: SreServiceListItem) => {
                setEditingService(service);
                setIsFormOpen(true);
              },
              onDelete: (service: SreServiceListItem) => {
                setArchivingService(service);
              },
            }}
          />
        </TabsContent>
      )}

      {isFormOpen && (
        <ServiceFormDialog
          open={isFormOpen}
          onOpenChange={handleFormOpenChange}
          service={editingService}
          onSaved={handleSaved}
        />
      )}

      <AlertDialog
        open={Boolean(archivingService)}
        // Escape or an outside click must not close it while the archive request is running.
        onOpenChange={(open) => !open && !isArchiving && setArchivingService(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive service?</AlertDialogTitle>
            <AlertDialogDescription>
              {archivingService?.name} will be archived, not deleted. Its
              incident history is kept, but its dependencies are marked stale
              and no longer appear in the topology.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isArchiving}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                // Stay open until the request finishes so the spinner and any error are visible.
                event.preventDefault();
                confirmArchive();
              }}
              disabled={isArchiving}
            >
              {isArchiving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Archive service
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Tabs>
  );
}
