"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import {
    Form,
    FormControl,
    FormField,
    FormItem,
    FormLabel,
    FormMessage,
} from "@/components/form";
import { Loader2, SaveIcon, Trash2, ArrowUp, ArrowRight, ArrowDown } from "lucide-react";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { toast } from "sonner";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { createRequirement, updateRequirement, syncRequirementTests, deleteRequirement } from "@/actions/requirements";
import { REQUIREMENTS_QUERY_KEY, REQUIREMENT_QUERY_KEY, REQUIREMENT_LINKED_TESTS_QUERY_KEY } from "@/hooks/use-requirements";
import type { CreateRequirementInput, UpdateRequirementInput } from "@/actions/requirements";
import { TagSelector, type Tag } from "@/components/ui/tag-selector";
import { useTags, useTagMutations, useRequirementTags, useSaveRequirementTags } from "@/hooks/use-tags";
import { getLinkedTests, type LinkedTest } from "@/actions/requirements";
import { useQuery } from "@tanstack/react-query";
import TestSelector from "@/components/shared/test-selector";
import { Test } from "@/components/jobs/schema";
import React from "react";
import { httpUrlSchema } from "@/lib/requirements/http-url-schema";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { canCreateRequirements, canCreateTags, canDeleteTags, canDeleteRequirements, canEditRequirements } from "@/lib/rbac/client-permissions";
import { useOpenedProjectId, useProjectContext } from "@/hooks/use-project-context";
import { useSession } from "@/utils/auth-client";
import { REQUIREMENTS_PATH } from "@/lib/requirements/url";
import { ACTION_ICON } from "@/lib/action-icons";

// Stable fallback: a fresh `[]` per render would re-run the linked-tests sync effect in a loop.
const NO_LINKED_TESTS: LinkedTest[] = [];

// Form schema - following best practices like job form
export const requirementFormSchema = z.object({
    title: z.string()
        .trim()
        .min(1, "Title is required")
        .max(500, "Title must be 500 characters or fewer"),
    // Optional, like the server (REST caps it at 10000; the column is unbounded text).
    description: z.string()
        .max(10000, "Description must be 10000 characters or fewer")
        .optional().nullable(),
    priority: z.enum(["low", "medium", "high"], {
        error: "Priority is required",
    }),
    tags: z.string().max(500, "Tags are too long").optional().nullable(),
    externalId: z.string().max(255, "External ID is too long").optional().nullable(),
    externalUrl: httpUrlSchema.max(2048, "URL is too long").optional().nullable().or(z.literal("")),
    externalProvider: z.string().max(50).optional().nullable(),
    // Client-side only field for provider type dropdown
    providerType: z.enum(["Jira", "GitHub", "Linear", "Other"]).optional(),
});

type FormData = z.infer<typeof requirementFormSchema>;

type RequirementFormProps = {
    mode: "create" | "edit";
    defaultValues?: Partial<FormData> & { id?: string };
    /** The updatedAt loaded with defaultValues, so a save over someone else's change is refused. */
    updatedAt?: Date | null;
    onSuccess?: (id: string) => void;
    onCancel?: () => void;
};

export function RequirementForm({
    mode,
    defaultValues,
    updatedAt,
    onSuccess,
    onCancel,
}: RequirementFormProps) {
    const router = useRouter();
    const queryClient = useQueryClient();
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [selectedTests, setSelectedTests] = useState<Test[]>([]);
    const [showDeleteDialog, setShowDeleteDialog] = useState(false);
    const [isDeleting, setIsDeleting] = useState(false);
    const loadedUpdatedAtRef = React.useRef(updatedAt && updatedAt.toISOString());

    // Define requirementId early so hooks can use it
    const requirementId = defaultValues?.id;

    // Get user context for RBAC (matching test-form.tsx pattern)
    const { currentProject } = useProjectContext();
    const openedProjectId = useOpenedProjectId();
    const { data: session } = useSession();
    const userRole = currentProject?.userRole;
    const userId = session?.user?.id;

    // Permission checks for tags (same pattern as test-form.tsx)
    const role = userRole ? normalizeRole(userRole) : null;
    const canUserCreateTags = role ? canCreateTags(role) : false;
    const canUserDeleteTags = role ? canDeleteTags(role) : false;
    const canUserDeleteRequirements = role ? canDeleteRequirements(role) : false;
    const canSave = role ? (mode === "create" ? canCreateRequirements(role) : canEditRequirements(role)) : false;

    // Function to check if specific tag can be deleted by current user
    const canDeleteSpecificTag = (tag: Tag): boolean => {
        if (!canUserDeleteTags || !role) return false;
        // PROJECT_EDITOR can only delete tags they created
        if (role.toString() === "project_editor") {
            return tag.createdByUserId === userId;
        }
        // PROJECT_ADMIN+ can delete any tag
        return ["project_admin", "org_admin", "org_owner", "super_admin"].includes(role.toString());
    };

    // Tag management - using proper hooks like test form
    const { tags: availableTags, isLoading: isLoadingAvailableTags } = useTags();
    const { requirementTags: fetchedTags, isSuccess: tagsRead, isFetchedAfterMount: tagsFresh, isError: tagsFailed, refetch: refetchTags } = useRequirementTags(requirementId ?? null);
    const { createTag, deleteTag } = useTagMutations();
    const saveRequirementTagsMutation = useSaveRequirementTags();

    // Track selected tags as proper Tag objects (like test form)
    const [selectedTags, setSelectedTags] = React.useState<Tag[]>([]);
    const [initialTags, setInitialTags] = React.useState<Tag[]>([]);
    // The picker opens only once this visit's fetch has landed: a cached or failed read could miss a tag.
    const [tagsLoaded, setTagsLoaded] = React.useState(false);
    const tagsUnknown = Boolean(requirementId) && !tagsLoaded;
    const isLoadingTags = isLoadingAvailableTags || tagsUnknown;

    // Initialize selected tags when fetched from API (edit mode)
    React.useEffect(() => {
        if (!requirementId) {
            setTagsLoaded(false);
            setSelectedTags([]);
            setInitialTags([]);
            return;
        }
        if (!tagsLoaded && tagsRead && tagsFresh) {
            setTagsLoaded(true);
            setSelectedTags(fetchedTags);
            setInitialTags(fetchedTags);
        }
    }, [fetchedTags, requirementId, tagsRead, tagsFresh, tagsLoaded]);

    const tagsChanged = React.useMemo(() => {
        if (!initialTags || initialTags.length === 0) {
            return selectedTags.length > 0;
        }

        if (initialTags.length !== selectedTags.length) {
            return true;
        }

        const initialTagIds = new Set(initialTags.map((tag) => tag.id));
        const selectedTagIds = new Set(selectedTags.map((tag) => tag.id));

        return (
            initialTagIds.size !== selectedTagIds.size ||
            !Array.from(initialTagIds).every((id) => selectedTagIds.has(id))
        );
    }, [initialTags, selectedTags]);

    const invalidatePostSaveQueries = React.useCallback(
        (targetId: string | null) => {
            void queryClient.invalidateQueries({ queryKey: REQUIREMENTS_QUERY_KEY, refetchType: "all" });
            if (targetId) {
                // Invalidate the single-requirement cache so re-editing shows fresh data
                void queryClient.invalidateQueries({
                    queryKey: [...REQUIREMENT_QUERY_KEY, targetId],
                    refetchType: "all",
                });
                void queryClient.invalidateQueries({
                    queryKey: [...REQUIREMENT_LINKED_TESTS_QUERY_KEY, targetId],
                    refetchType: "all",
                });
            }
        },
        [queryClient]
    );

    const navigateToRequirementsList = React.useCallback(() => {
        // Use replace instead of push: semantically correct after form
        // submission (prevents back-button returning to the filled form)
        // and more resilient to any pending router state updates.
        router.replace(REQUIREMENTS_PATH);
    }, [router]);

    // Save tags after requirement is created/updated
    // Returns false when the tags could not be saved (the requirement itself is already saved).
    async function saveRequirementTags(targetId: string): Promise<boolean> {
        if (!targetId) return true;
        try {
            await saveRequirementTagsMutation.mutateAsync({
                requirementId: targetId,
                from: initialTags.map((tag) => tag.id),
                to: selectedTags.map((tag) => tag.id),
            });
            return true;
        } catch (error) {
            console.error("Error saving requirement tags:", error);
            return false;
        }
    }

    // Handle tag change from TagSelector
    const handleTagChange = (tags: Tag[]) => {
        setSelectedTags(tags);
    };

    const form = useForm<FormData>({
        resolver: zodResolver(requirementFormSchema),
        mode: "onSubmit",
        defaultValues: {
            title: defaultValues?.title ?? "",
            description: defaultValues?.description ?? "",
            priority: defaultValues?.priority ?? "medium",
            tags: defaultValues?.tags ?? "",
            externalId: defaultValues?.externalId ?? "",
            externalUrl: defaultValues?.externalUrl ?? "",
            externalProvider: defaultValues?.externalProvider ?? "",
            providerType: ["Jira", "GitHub", "Linear"].includes(defaultValues?.externalProvider ?? "")
                ? (defaultValues?.externalProvider as "Jira" | "GitHub" | "Linear")
                : (defaultValues?.externalProvider ? "Other" : undefined),
        },
    });

    // Fetch linked tests if in edit mode
    const { data: linkedTests = NO_LINKED_TESTS, isSuccess, isFetchedAfterMount, isError: linkedTestsFailed, refetch: refetchLinkedTests } = useQuery<LinkedTest[]>({
        queryKey: [...REQUIREMENT_LINKED_TESTS_QUERY_KEY, requirementId],
        queryFn: async () => requirementId ? getLinkedTests(requirementId) : [],
        enabled: !!requirementId && mode === "edit",
        staleTime: 0,
        refetchOnMount: 'always',
    });

    // Save stays off until this visit's fetch has landed (see onSubmit), so a click waits instead of being refused.
    const linkedTestsReady = mode !== "edit" || (isSuccess && isFetchedAfterMount);

    // Sync linked tests with selected tests state
    useEffect(() => {
        if (mode !== "edit") {
            return;
        }

        if (linkedTests.length > 0) {
            const mappedTests: Test[] = linkedTests.map(t => ({
                id: t.id,
                name: t.name,
                description: t.description,
                type: t.type as any,
                status: "running",
                lastRunAt: null,
                duration: null,
                tags: t.tags
            }));
            setSelectedTests(mappedTests);
            return;
        }

        setSelectedTests([]);
    }, [linkedTests, mode]);

    const onSubmit = form.handleSubmit(async (values: FormData) => {
        // Saving replaces the whole link list, so it needs the current links, fetched on this visit:
        // a cached list (from earlier or another tab) could be missing links and would delete them.
        if (mode === "edit" && !(isSuccess && isFetchedAfterMount)) {
            toast.error("Linked tests haven't loaded yet", {
                description: "Wait for them to load, or reload the page, then save again.",
            });
            return;
        }
        setIsSubmitting(true);

        try {
            const cleanedData = {
                ...values,
                description: values.description?.trim() ? values.description : null,
                externalId: values.externalId && values.externalId.length > 0 ? values.externalId : null,
                externalUrl: values.externalUrl && values.externalUrl.length > 0 ? values.externalUrl : null,
                // If provider type is not 'Other', use the type as the provider name.
                // If it is 'Other', keep the manually entered externalProvider value.
                externalProvider: values.providerType && values.providerType !== "Other"
                    ? values.providerType
                    : (values.externalProvider && values.externalProvider.length > 0 ? values.externalProvider : null),
            };

            // Clean un-needed client-side fields
            delete (cleanedData as any).providerType;

            let targetId = requirementId;

            if (mode === "create") {
                const result = await createRequirement(cleanedData as CreateRequirementInput, openedProjectId);
                if (!result.success) {
                    throw new Error(result.error || "Failed to create requirement");
                }
                targetId = result.id;
            } else {
                if (!targetId) throw new Error("Missing requirement ID");
                const result = await updateRequirement({
                    id: targetId,
                    ...cleanedData,
                    expectedUpdatedAt: loadedUpdatedAtRef.current,
                } as UpdateRequirementInput);
                if (!result.success) {
                    throw new Error(result.error || "Failed to update requirement");
                }
                // A retry after its tests or tags failed builds on this save.
                loadedUpdatedAtRef.current = result.updatedAt;
            }

            // Handle Test Linking/Unlinking
            let tagsSaved = true;
            let testsLinked = true;
            if (targetId) {
                const currentIds = Array.from(new Set(selectedTests.map(t => t.id)));
                const originalIds = mode === "edit" ? Array.from(new Set(linkedTests.map(t => t.id))) : [];

                const testsChanged =
                    currentIds.length !== originalIds.length ||
                    currentIds.some((id) => !originalIds.includes(id));

                if (testsChanged) {
                    const syncResult = await syncRequirementTests(targetId, currentIds);
                    if (!syncResult.success) {
                        // The requirement exists: still save its tags, then report below.
                        if (mode !== "create") {
                            throw new Error(syncResult.error || "Failed to sync requirement tests");
                        }
                        testsLinked = false;
                    }
                }

                // Save tags only when changed to avoid unnecessary API/DB work
                if (tagsChanged) {
                    tagsSaved = await saveRequirementTags(targetId);
                }
            }

            invalidatePostSaveQueries(targetId ?? null);

            if (!tagsSaved || !testsLinked) {
                const failed = [!testsLinked && "tests could not be linked", !tagsSaved && "tags could not be saved"]
                    .filter(Boolean)
                    .join(" and its ");
                toast.error(
                    mode === "create"
                        ? `Requirement created, but its ${failed}`
                        : `Requirement saved, but its ${failed}`,
                    {
                        description:
                            mode === "create"
                                ? "Open it, fix what failed, and save again."
                                : "Click Save Changes again to retry the tags.",
                    }
                );
                // Open the saved requirement so a retry does not create a duplicate.
                if (mode === "create" && targetId) router.push(`/requirements/edit/${targetId}`);
                return;
            }

            toast.success(mode === "create" ? "Requirement created" : "Requirement updated");

            if (onSuccess && targetId) {
                onSuccess(targetId);
            } else {
                navigateToRequirementsList();
            }

        } catch (error) {
            console.error("Failed to save requirement:", error);
            toast.error("Failed to save requirement", {
                description: error instanceof Error ? error.message : "An unexpected error occurred",
            });
        } finally {
            setIsSubmitting(false);
        }
    });

    const handleCancel = () => {
        if (onCancel) {
            onCancel();
            return;
        }

        navigateToRequirementsList();
    };

    const handleDelete = async () => {
        if (!requirementId) return;
        setIsDeleting(true);
        try {
            const result = await deleteRequirement(requirementId);
            if (!result.success) {
                throw new Error(result.error || "Failed to delete requirement");
            }
            toast.success("Requirement deleted");
            queryClient.invalidateQueries({ queryKey: REQUIREMENTS_QUERY_KEY, refetchType: 'all' });
            navigateToRequirementsList();
        } catch (error) {
            console.error("Failed to delete requirement:", error);
            toast.error("Failed to delete requirement", {
                description: error instanceof Error ? error.message : "An unexpected error occurred",
            });
        } finally {
            setIsDeleting(false);
            setShowDeleteDialog(false);
        }
    };

    return (
        <div className="flex flex-1 flex-col p-4">
            <Card className="flex-1">
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-6">
                    <div>
                        <CardTitle>
                            {mode === "create" ? "Create New Requirement" : "Edit Requirement"}
                        </CardTitle>
                        <CardDescription className="mt-2">
                            {mode === "create"
                                ? "Define a testable requirement for your project"
                                : "Update requirement details"}
                        </CardDescription>
                    </div>
                    {mode === "edit" && canUserDeleteRequirements && (
                        <div className="flex space-x-2">
                            <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
                                <AlertDialogTrigger asChild>
                                    <Button
                                        variant="outline"
                                        size="sm"
                                    >
                                        <Trash2 className={`h-4 w-4 mr-2 ${ACTION_ICON.delete}`} />
                                        Delete
                                    </Button>
                                </AlertDialogTrigger>
                                <AlertDialogContent>
                                    <AlertDialogHeader>
                                        <AlertDialogTitle>Are you absolutely sure?</AlertDialogTitle>
                                        <AlertDialogDescription>
                                            This action cannot be undone. This will permanently delete the requirement.
                                        </AlertDialogDescription>
                                    </AlertDialogHeader>
                                    <AlertDialogFooter>
                                        <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
                                        <AlertDialogAction
                                            onClick={(e) => {
                                                e.preventDefault();
                                                handleDelete();
                                            }}
                                            className="bg-red-600 hover:bg-red-700"
                                            disabled={isDeleting}
                                        >
                                            {isDeleting ? "Deleting..." : "Delete"}
                                        </AlertDialogAction>
                                    </AlertDialogFooter>
                                </AlertDialogContent>
                            </AlertDialog>
                        </div>
                    )}
                </CardHeader>
                <CardContent className="space-y-6">
                    <Form {...form}>
                        <form onSubmit={onSubmit} className="space-y-6">
                            <div className="flex flex-col space-y-8">
                                <div className="grid grid-cols-1 xl:grid-cols-2 gap-8 items-start">
                                    {/* Left Column: Core Details */}
                                    <div className="space-y-6">
                                        <div className="space-y-4">
                                            <FormField
                                                control={form.control}
                                                name="title"
                                                render={({ field }) => (
                                                    <FormItem>
                                                        <FormLabel>Title</FormLabel>
                                                        <FormControl>
                                                            <Input
                                                                {...field}
                                                                placeholder="User should be able to..."
                                                                disabled={isSubmitting}
                                                            />
                                                        </FormControl>
                                                        <FormMessage />
                                                    </FormItem>
                                                )}
                                            />

                                            <FormField
                                                control={form.control}
                                                name="description"
                                                render={({ field }) => (
                                                    <FormItem>
                                                        <FormLabel>Description</FormLabel>
                                                        <FormControl>
                                                            <Textarea
                                                                {...field}
                                                                value={field.value ?? ""}
                                                                placeholder="Detailed description of the requirement..."
                                                                className="min-h-[120px]"
                                                                disabled={isSubmitting}
                                                            />
                                                        </FormControl>
                                                        <FormMessage />
                                                    </FormItem>
                                                )}
                                            />
                                        </div>
                                    </div>

                                    {/* Right Column: Metadata & Links */}
                                    <div className="space-y-6">
                                        {/* External Links */}
                                        <div className="space-y-4 p-4 border rounded-lg bg-muted/20">
                                            <div>
                                                <h4 className="font-medium text-sm">External Link</h4>
                                                <p className="text-xs text-muted-foreground mt-1">
                                                    Link to specific tickets or issues in other systems
                                                </p>
                                            </div>

                                            <div className="space-y-4">
                                                <div className="grid grid-cols-2 gap-4">
                                                    <FormField
                                                        control={form.control}
                                                        name="providerType"
                                                        render={({ field }) => (
                                                            <FormItem>
                                                                <FormLabel className="text-xs">Provider</FormLabel>
                                                                <Select
                                                                    value={field.value}
                                                                    onValueChange={(val) => {
                                                                        field.onChange(val);
                                                                        // If switching away from Other, clear custom provider input or set it to the new type?
                                                                        // Actually, we want to clear the manual input if they pick a standard one?
                                                                        // For now, let's just update the type. The submit handler resolves the final value.
                                                                        if (val !== "Other") {
                                                                            form.setValue("externalProvider", val);
                                                                        } else {
                                                                            form.setValue("externalProvider", ""); // Clear for new input
                                                                        }
                                                                    }}
                                                                    disabled={isSubmitting}
                                                                >
                                                                    <FormControl>
                                                                        <SelectTrigger>
                                                                            <SelectValue placeholder="Select..." />
                                                                        </SelectTrigger>
                                                                    </FormControl>
                                                                    <SelectContent>
                                                                        <SelectItem value="Jira">Jira</SelectItem>
                                                                        <SelectItem value="GitHub">GitHub</SelectItem>
                                                                        <SelectItem value="Linear">Linear</SelectItem>
                                                                        <SelectItem value="Other">Other</SelectItem>
                                                                    </SelectContent>
                                                                </Select>
                                                                <FormMessage />
                                                            </FormItem>
                                                        )}
                                                    />

                                                    {form.watch("providerType") === "Other" && (
                                                        <FormField
                                                            control={form.control}
                                                            name="externalProvider"
                                                            render={({ field }) => (
                                                                <FormItem>
                                                                    <FormLabel className="text-xs">Specify Provider</FormLabel>
                                                                    <FormControl>
                                                                        <Input {...field} value={field.value ?? ""} placeholder="e.g. Asana" disabled={isSubmitting} />
                                                                    </FormControl>
                                                                    <FormMessage />
                                                                </FormItem>
                                                            )}
                                                        />
                                                    )}


                                                </div>
                                                <FormField
                                                    control={form.control}
                                                    name="externalUrl"
                                                    render={({ field }) => (
                                                        <FormItem>
                                                            <FormLabel className="text-xs">URL</FormLabel>
                                                            <FormControl>
                                                                <Input {...field} value={field.value ?? ""} placeholder="https://..." disabled={isSubmitting} />
                                                            </FormControl>
                                                            <FormMessage />
                                                        </FormItem>
                                                    )}
                                                />
                                            </div>
                                        </div>
                                    </div>
                                </div>

                                {/* Test Selector - Full Width */}
                                <div className="space-y-2">
                                    <TestSelector
                                        selectedTests={selectedTests}
                                        onTestsSelected={setSelectedTests}
                                        buttonLabel="Link Tests"
                                        emptyStateMessage="No tests linked"
                                        required={false}
                                        hideExecutionOrder={true}
                                        entityName="requirement"
                                        headerActions={
                                            <div className="flex flex-wrap items-center gap-2">
                                                <FormField
                                                    control={form.control}
                                                    name="tags"
                                                    render={() => (
                                                        <FormItem className="space-y-0 max-w-[800px] min-w-[200px]">
                                                            <FormControl>
                                                                <div className="[&>div]:min-h-[36px] [&>div]:h-9">
                                                                    <TagSelector
                                                                        value={selectedTags}
                                                                        onChange={handleTagChange}
                                                                        availableTags={availableTags}
                                                                        onCreateTag={canUserCreateTags ? async (name, color) => {
                                                                            const newTag = await createTag.mutateAsync({ name, color });
                                                                            // Add to selected tags immediately
                                                                            setSelectedTags(prev => [...prev, newTag]);
                                                                            return newTag;
                                                                        } : undefined}
                                                                        onDeleteTag={canUserDeleteTags ? async (tagId) => {
                                                                            await deleteTag.mutateAsync(tagId);
                                                                            // Remove from selected tags if present
                                                                            setSelectedTags(prev => prev.filter(t => t.id !== tagId));
                                                                        } : undefined}
                                                                        canDeleteTag={canDeleteSpecificTag}
                                                                        placeholder="Tags..."
                                                                        disabled={isSubmitting || isLoadingTags}
                                                                    />
                                                                </div>
                                                            </FormControl>
                                                        </FormItem>
                                                    )}
                                                />
                                                <FormField
                                                    control={form.control}
                                                    name="priority"
                                                    render={({ field }) => (
                                                        <FormItem className="space-y-0 w-[140px]">
                                                            <Select
                                                                value={field.value ?? undefined}
                                                                onValueChange={(value) => field.onChange(value as "low" | "medium" | "high")}
                                                                disabled={isSubmitting}
                                                            >
                                                                <FormControl>
                                                                    <SelectTrigger className="h-9" aria-label="Priority">
                                                                        <SelectValue placeholder="Priority" />
                                                                    </SelectTrigger>
                                                                </FormControl>
                                                                <SelectContent>
                                                                    <SelectItem value="high">
                                                                        <span className="flex items-center gap-2">
                                                                            <ArrowUp className="h-4 w-4 text-red-500" />
                                                                            High
                                                                        </span>
                                                                    </SelectItem>
                                                                    <SelectItem value="medium">
                                                                        <span className="flex items-center gap-2">
                                                                            <ArrowRight className="h-4 w-4 text-yellow-500" />
                                                                            Medium
                                                                        </span>
                                                                    </SelectItem>
                                                                    <SelectItem value="low">
                                                                        <span className="flex items-center gap-2">
                                                                            <ArrowDown className="h-4 w-4 text-blue-500" />
                                                                            Low
                                                                        </span>
                                                                    </SelectItem>
                                                                </SelectContent>
                                                            </Select>
                                                        </FormItem>
                                                    )}
                                                />
                                            </div>
                                        }
                                    />
                                </div>
                            </div>

                            {/* Action Buttons */}
                            <div className="flex justify-end space-x-4 pt-6 border-t">
                                <Button
                                    type="button"
                                    variant="outline"
                                    onClick={handleCancel}
                                    disabled={isSubmitting}
                                >
                                    Cancel
                                </Button>
                                {tagsFailed && tagsUnknown && (
                                    <Button type="button" variant="ghost" onClick={() => void refetchTags()}>
                                        Could not load tags. Retry
                                    </Button>
                                )}
                                {linkedTestsFailed && !linkedTestsReady && (
                                    <Button type="button" variant="ghost" onClick={() => void refetchLinkedTests()}>
                                        Could not load linked tests. Retry
                                    </Button>
                                )}
                                <Button
                                    type="submit"
                                    className="flex items-center"
                                    disabled={isSubmitting || !linkedTestsReady || !canSave}
                                    title={role && !canSave ? `Insufficient permissions to ${mode} requirements` : undefined}
                                >
                                    {isSubmitting ? (
                                        <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                                    ) : (
                                        <SaveIcon className="h-4 w-4 mr-2" />
                                    )}
                                    {isSubmitting
                                        ? "Saving..."
                                        : !linkedTestsReady && !linkedTestsFailed
                                            ? "Loading linked tests..."
                                        : mode === "create"
                                            ? "Create Requirement"
                                            : "Save Changes"}
                                </Button>
                            </div>
                        </form>
                    </Form>
                </CardContent>
            </Card>
        </div>
    );
}
