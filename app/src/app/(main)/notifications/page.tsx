"use client";

import React, { useState, useEffect, Suspense } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  FormSheet,
  FormSheetContent,
  FormSheetDescription,
  FormSheetHeader,
  FormSheetTitle,
} from "@/components/ui/form-sheet";
import { useRouter, useSearchParams } from "next/navigation";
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
import { NotificationProviderForm } from "@/components/alerts/notification-provider-form";
import { Plus, BellRing, History, Smartphone, Users } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DeliveryHistory } from "@/components/alerts/delivery-history";
import { Phones, usePhones } from "@/components/alerts/phones";
import { InfoPopover } from "@/components/ui/info-popover";

import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { PageHeader } from "@/components/shared/page-header";
import { toast } from "sonner";
import { NotificationChannelsComponent } from "@/components/alerts/notification-channels-component";
import { NotificationChannel } from "@/components/alerts/notification-channels-schema";
import {
  type NotificationProviderType,
  type NotificationProviderConfig,
} from "@/db/schema";
import { useProjectContext } from "@/hooks/use-project-context";
import { canCreateNotifications } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import {
  useNotificationProviders,
  useNotificationProviderMutations,
  type NotificationProvider,
} from "@/hooks/use-alerts";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { ListErrorState } from "@/components/shared/list-states";
import { NAV } from "@/lib/nav-areas";

function NotificationsPage() {
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  const router = useRouter();

  const { providers, isLoading: providersLoading, error: providersError, refetch: refetchProviders } = useNotificationProviders();
  const { createProvider, updateProvider, deleteProvider } = useNotificationProviderMutations();

  // Get user permissions
  const { currentProject } = useProjectContext();
  const normalizedRole = normalizeRole(currentProject?.userRole);
  const canCreate = canCreateNotifications(normalizedRole);
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [editingProvider, setEditingProvider] =
    useState<NotificationProvider | null>(null);
  const [deletingProvider, setDeletingProvider] =
    useState<NotificationProvider | null>(null);
  const searchParams = useSearchParams();
  // Shown once the person has signed in to the mobile app.
  const phones = usePhones();
  const requestedTab = searchParams.get("tab");
  const tab = requestedTab === "history" || (requestedTab === "phones" && phones.length > 0) ? requestedTab : "channels";
  const onTabChange = (next: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (next === "channels") params.delete("tab");
    else params.set("tab", next);
    const qs = params.toString();
    router.replace(qs ? `/notifications?${qs}` : "/notifications", { scroll: false });
  };
  const [preselectedType, setPreselectedType] = useState<
    NotificationProviderType | undefined
  >(undefined);

  useEffect(() => {
    const create = searchParams.get("create");
    const type = searchParams.get("type");

    if (create === "true" && canCreate) {
      if (
        type &&
        ["email", "slack", "webhook", "telegram", "discord", "teams"].includes(type)
      ) {
        setPreselectedType(type as NotificationProviderType);
      }
      setIsCreateDialogOpen(true);
    }
  }, [searchParams, canCreate]);

  const breadcrumbs = [
    { label: "Home", href: "/" },
    { label: "Notifications", isCurrentPage: true },
  ];

  const handleCreateProvider = async (newProvider: {
    type: string;
    config: Record<string, unknown>;
  }) => {
    await createProvider.mutateAsync(newProvider);
    handleCreateDialogChange(false);
    toast.success("Notification channel created successfully");
  };

  const handleEditProvider = (provider: NotificationProvider) => {
    setEditingProvider(provider);
    setIsEditDialogOpen(true);
  };

  const handleUpdateProvider = async (updatedProvider: {
    type: string;
    config: Record<string, unknown>;
  }) => {
    if (editingProvider) {
      await updateProvider.mutateAsync({
        id: editingProvider.id,
        type: updatedProvider.type,
        config: updatedProvider.config,
      });
      setIsEditDialogOpen(false);
      setEditingProvider(null);
      toast.success("Notification channel updated successfully");
    }
  };

  const handleDeleteProviderWithConfirmation = (
    provider: NotificationProvider
  ) => {
    setDeletingProvider(provider);
    setIsDeleteDialogOpen(true);
  };

  const confirmDeleteProvider = async () => {
    if (deletingProvider) {
      // Check if provider is in use before deleting
      try {
        const response = await fetch(
          `/api/notification-providers/${deletingProvider.id}/usage`
        );
        if (response.ok) {
          const usageData = await response.json();
          if (usageData.isInUse) {
            // Close the dialog first
            setIsDeleteDialogOpen(false);
            setDeletingProvider(null);

            // Show error toast - provider is in use
            toast.error("Cannot delete provider", {
              description:
                "This channel is currently being used by one or more monitors or jobs. Please remove it first to delete it.",
            });
            return;
          }
        }
      } catch (error) {
        console.error("Error checking provider usage:", error);
        toast.error("Error checking provider usage", {
          description:
            "Unable to verify if provider is in use. Please try again.",
        });
        return;
      }

      try {
        await deleteProvider.mutateAsync(deletingProvider.id);
        toast.success("Notification channel deleted successfully");
      } catch (error) {
        console.error("Error deleting provider:", error);
        toast.error("Failed to delete notification channel");
      } finally {
        setIsDeleteDialogOpen(false);
        setDeletingProvider(null);
      }
    }
  };

  const handleEditChannel = (channel: NotificationChannel) => {
    // The fetched provider carries maskedFields; without them hidden secrets look empty and required.
    const fetched = providers.find((p) => p.id === channel.id);
    if (fetched) return handleEditProvider(fetched);
    const provider: NotificationProvider = {
      id: channel.id,
      name: channel.name,
      type: channel.type,
      config: channel.config,
      isEnabled: channel.isEnabled,
      createdAt: channel.createdAt,
      updatedAt: channel.updatedAt,
      lastUsed: channel.lastUsed,
    };
    handleEditProvider(provider);
  };

  const handleDeleteChannel = (channel: NotificationChannel) => {
    const provider: NotificationProvider = {
      id: channel.id,
      name: channel.name,
      type: channel.type,
      config: channel.config,
      isEnabled: channel.isEnabled,
      createdAt: channel.createdAt,
      updatedAt: channel.updatedAt,
      lastUsed: channel.lastUsed,
    };
    handleDeleteProviderWithConfirmation(provider);
  };

  const openCreateDialog = (type?: NotificationProviderType) => {
    setPreselectedType(type);
    setIsCreateDialogOpen(true);
  };

  const handleCreateDialogChange = (open: boolean) => {
    setIsCreateDialogOpen(open);
    if (!open) {
      setPreselectedType(undefined);
      const params = new URLSearchParams(searchParams.toString());
      if (params.has("create") || params.has("type")) {
        params.delete("create");
        params.delete("type");
        const nextQuery = params.toString();
        router.replace(nextQuery ? `/notifications?${nextQuery}` : "/notifications", {
          scroll: false,
        });
      }
    }
  };


  return (
    <div data-fit-fill className="flex flex-1 flex-col">
      <PageBreadcrumbs items={breadcrumbs} />
      <div data-fit-fill className="flex flex-1 flex-col">
        <Card data-fit-fill className="m-4 shadow-sm flex-1">
          <CardContent className="p-6">
            <div className="space-y-4">
              <Tabs value={tab} onValueChange={onTabChange} className="w-full">
                <PageHeader
                  title="Notifications"
                  icon={NAV.notifications.icon}
                  tone={NAV.notifications.tone}
                  description="Choose where Supercheck sends alerts and incident updates, and see what was sent"
                  titleAdornment={
                    <InfoPopover
                      label="About notifications"
                      title="Notifications"
                      icon={NAV.notifications.icon}
                      items={[
                        { icon: BellRing, title: "Channels", description: "Where Supercheck sends alerts and incident updates." },
                        { icon: History, title: "Delivery history", description: "The alert notifications sent for your monitors and jobs." },
                        { icon: Users, title: "Status page subscribers", description: "Managed on each status page." },
                      ]}
                    />
                  }
                  actions={
                    <div className="flex flex-wrap items-center gap-2">
                      <TabsList>
                        <TabsTrigger value="channels" className="gap-2">
                          <BellRing className="h-4 w-4" />
                          Channels
                        </TabsTrigger>
                        <TabsTrigger value="history" className="gap-2">
                          <History className="h-4 w-4" />
                          Delivery history
                        </TabsTrigger>
                        {phones.length > 0 && (
                          <TabsTrigger value="phones" className="gap-2">
                            <Smartphone className="h-4 w-4" />
                            My phones
                          </TabsTrigger>
                        )}
                      </TabsList>
                      {tab === "channels" && (providers.length > 0 || providersLoading) ? (
                        <Button onClick={() => openCreateDialog()} disabled={!canCreate}>
                          <Plus className="h-4 w-4" />
                          Create channel
                        </Button>
                      ) : null}
                    </div>
                  }
                />

                <TabsContent value="channels" className="mt-0 pt-4">
                  {providersError ? (
                    <ListErrorState title="Failed to fetch notification channels" error={providersError} onRetry={() => refetchProviders()} />
                  ) : providers.length === 0 && !providersLoading ? (
                    <DashboardEmptyState
                      className="min-h-[420px]"
                      title="No notification channels"
                      description="Add your first notification channel to start receiving alerts"
                      icon={<BellRing className="h-10 w-10" />}
                      action={
                        <Button onClick={() => openCreateDialog()} disabled={!canCreate}>
                          <Plus className="h-4 w-4 mr-2" />
                          Create channel
                        </Button>
                      }
                    />
                  ) : (
                    <NotificationChannelsComponent
                      onEditChannel={handleEditChannel}
                      onDeleteChannel={handleDeleteChannel}
                      providersData={providers.map((p) => ({
                        id: p.id,
                        name: p.name,
                        type: p.type,
                        config: p.config,
                        isEnabled: p.isEnabled,
                        createdAt: p.createdAt,
                        updatedAt: p.updatedAt || p.createdAt,
                        lastUsed: p.lastUsed,
                        health: p.health,
                        lastTest: p.lastTest,
                        usage: p.usage,
                        createdByName: p.createdByName ?? null,
                        createdByImage: p.createdByImage ?? null,
                      }))}
                      refreshTrigger={0}
                    />
                  )}

                </TabsContent>
                <TabsContent value="history" className="mt-0 pt-4">
                  <DeliveryHistory />
                </TabsContent>
                <TabsContent value="phones" className="mt-0 pt-4">
                  <Phones phones={phones} />
                </TabsContent>
              </Tabs>
            </div>

            <FormSheet
              open={isCreateDialogOpen}
              onOpenChange={handleCreateDialogChange}
            >
              <FormSheetContent>
                <FormSheetHeader>
                  <FormSheetTitle>Create channel</FormSheetTitle>
                  <FormSheetDescription>
                    Add a new way to receive alert notifications
                  </FormSheetDescription>
                </FormSheetHeader>
                <NotificationProviderForm
                  onSuccess={handleCreateProvider}
                  onCancel={() => handleCreateDialogChange(false)}
                  defaultType={preselectedType}
                />
              </FormSheetContent>
            </FormSheet>

            <FormSheet open={isEditDialogOpen} onOpenChange={setIsEditDialogOpen}>
              <FormSheetContent>
                <FormSheetHeader>
                  <FormSheetTitle>Edit notification channel</FormSheetTitle>
                  <FormSheetDescription>
                    Update your notification channel settings
                  </FormSheetDescription>
                </FormSheetHeader>
                {editingProvider && (
                  <NotificationProviderForm
                    initialData={editingProvider}
                    onSuccess={handleUpdateProvider}
                    onCancel={() => {
                      setIsEditDialogOpen(false);
                      setEditingProvider(null);
                    }}
                  />
                )}
              </FormSheetContent>
            </FormSheet>

            <AlertDialog
              open={isDeleteDialogOpen}
              onOpenChange={setIsDeleteDialogOpen}
            >
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete Notification Channel</AlertDialogTitle>
                  <AlertDialogDescription>
                    Are you sure you want to delete &quot;
                    {((
                      deletingProvider?.config as Record<string, unknown>
                    )?.name as string) || deletingProvider?.type}
                    &quot;?
                    <br />
                    <br />
                    <strong>Note: </strong> This action cannot be undone. Make
                    sure this channel is not being used by any monitors or jobs.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel
                    onClick={() => {
                      setIsDeleteDialogOpen(false);
                      setDeletingProvider(null);
                    }}
                  >
                    Cancel
                  </AlertDialogCancel>
                  <AlertDialogAction
                    onClick={confirmDeleteProvider}
                    className="bg-red-600 hover:bg-red-700 focus:ring-red-600"
                  >
                    Delete
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </CardContent>
        </Card>
      </div>
    </div >
  );
}

export default function NotificationsPageWrapper() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[400px] items-center justify-center">
          <SupercheckLoading size="md" message="Loading notifications..." />
        </div>
      }
    >
      <NotificationsPage />
    </Suspense>
  );
}
