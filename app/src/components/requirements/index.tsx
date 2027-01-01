"use client";

import { ListCapNote, ListErrorState } from "@/components/shared/list-states";
import React, { useState, useCallback, useMemo, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Row } from "@tanstack/react-table";
import { columns } from "./columns";
import { DataTable } from "./data-table";
import { useRequirementsStats } from "@/hooks/use-requirements-stats";
import { PageHeader } from "@/components/shared/page-header";
import { PageHelp } from "@/components/shared/page-help";
import { DataTableSkeleton } from "@/components/ui/data-table-skeleton";
import {
    FormSheet,
    FormSheetBody,
    FormSheetContent,
    FormSheetDescription,
    FormSheetHeader,
    FormSheetTitle,
} from "@/components/ui/form-sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button, buttonVariants } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { UUIDField } from "@/components/ui/uuid-field";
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
    CalendarIcon,
    ClockIcon,
    Pencil,
    Trash2,

    ExternalLink,
    CheckCircle,
    XCircle,
    CircleDashed,
    FileText,
    ArrowUp,
    ArrowRight,
    ArrowDown,

    Target,
    Plus,

    Chrome,
    ArrowLeftRight,
    Database,
    SquareFunction,
    Bot,
    Sparkles,
} from "lucide-react";
import { InfoPopover } from "@/components/ui/info-popover";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { K6Logo } from "@/components/logo/k6-logo";
import { toast } from "sonner";
import { formatDistanceToNow } from "date-fns";
import { useRequirements, useRequirement, useRequirementMutations, type Requirement as ApiRequirement, REQUIREMENT_LINKED_TESTS_QUERY_KEY } from "@/hooks/use-requirements";
import { useLinkedSearch } from "@/hooks/use-linked-search";
import { useTags } from "@/hooks/use-tags";
import { useRequirementPermissions } from "@/hooks/use-rbac-permissions";

import { getLinkedTests } from "@/actions/requirements";
import { useQuery, useIsRestoring } from "@tanstack/react-query";
import { Requirement } from "./schema";
import { RequirementTestDataTable } from "./requirement-test-data-table";
import { createRequirementTestColumns } from "./requirement-test-columns";
import { DocumentsList } from "./documents-list";
import { NAV } from "@/lib/nav-areas";
import { TYPE_CHIP, TYPE_HOVER_BORDER, typeTone } from "@/lib/type-tones";
import { ACTION_ICON } from "@/lib/action-icons";

// GET /api/requirements caps pageSize at this value and the list sends none.
const REQUIREMENTS_LIST_CAP = 500;

const statusConfig = {
    covered: { label: "Covered", icon: CheckCircle, color: "text-success", bgColor: "bg-success/10" },
    failing: { label: "Failing", icon: XCircle, color: "text-failure", bgColor: "bg-failure/10" },
    missing: { label: "No test yet", icon: CircleDashed, color: "text-gray-400", bgColor: "bg-gray-400/10" },
} as const;

const priorityConfig = {
    high: { label: "High", icon: ArrowUp, color: "text-orange-500", bgColor: "bg-orange-500/10" },
    medium: { label: "Medium", icon: ArrowRight, color: "text-yellow-500", bgColor: "bg-yellow-500/10" },
    low: { label: "Low", icon: ArrowDown, color: "text-gray-400", bgColor: "bg-gray-400/10" },
} as const;

// GET /api/requirements/:id returns the detail DTO (coverage.status, tag names), not the list row shape.
function detailToListRow(d: ApiRequirement, availableTags: { id: string; name: string; color: string | null }[]): ApiRequirement {
    const dto = d as unknown as {
        tags?: (string | { id: string; name: string; color: string | null })[];
        coverage?: { status: ApiRequirement["coverageStatus"]; linkedTestCount: number; passedTestCount: number; failedTestCount: number } | null;
    };
    return {
        ...d,
        tags: (dto.tags ?? []).map((t) => {
            if (typeof t !== "string") return t;
            const known = availableTags.find((a) => a.name === t);
            return { id: known?.id ?? t, name: t, color: known?.color ?? null };
        }),
        coverageStatus: dto.coverage?.status ?? d.coverageStatus ?? "missing",
        linkedTestCount: dto.coverage?.linkedTestCount ?? d.linkedTestCount ?? 0,
        passedTestCount: dto.coverage?.passedTestCount ?? d.passedTestCount ?? 0,
        failedTestCount: dto.coverage?.failedTestCount ?? d.failedTestCount ?? 0,
    };
}

export default function RequirementsPage() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const { canCreateRequirement, canEditRequirement, canDeleteRequirement } = useRequirementPermissions();



    const [activeTab, setActiveTab] = useState("requirements");
    const linkedSearch = useLinkedSearch();
    // A search link lands on the list, also from the Documents tab.
    const [shownSearch, setShownSearch] = useState(linkedSearch.key);
    if (linkedSearch.key !== shownSearch) {
        setShownSearch(linkedSearch.key);
        setActiveTab("requirements");
    }
    const { data: stats } = useRequirementsStats();

    const isMounted = useSyncExternalStore(
        () => () => { },
        () => true,
        () => false
    );

    // Fetch requirements with React Query
    const { requirements: rawRequirements, isLoading, isRestoring: reqIsRestoring, error, refetch } = useRequirements();
    const { deleteRequirement: deleteMutation } = useRequirementMutations();

    // Fetch available tags for coloring (used for fallback if tag doesn't have color)
    const { tags: availableTags } = useTags();

    // Transform to UI format - tags now come as proper objects from the API
    const withTagColors = useCallback((r: ApiRequirement) => ({
        ...r,
        // Apply "ai" tag special color if needed
        tags: (r.tags || []).map((tag) => ({
            ...tag,
            color: tag.name === "ai" ? "#a855f7" : (tag.color || availableTags.find(t => t.id === tag.id)?.color || null),
        })),
    }), [availableTags]);
    const requirements = useMemo<Requirement[]>(
        () => (rawRequirements ?? []).map(withTagColors),
        [rawRequirements, withTagColors]
    );

    // URL-based selected requirement
    const requirementIdFromUrl = searchParams.get("id");
    const listedRequirement = requirementIdFromUrl ? requirements.find((r) => r.id === requirementIdFromUrl) : undefined;
    // A deep link to a requirement beyond the list cap is not in the list: fetch it on its own.
    const needsOwnFetch = !!requirementIdFromUrl && !isLoading && !listedRequirement && requirements.length >= REQUIREMENTS_LIST_CAP;
    const { data: fetchedRequirement } = useRequirement(needsOwnFetch ? requirementIdFromUrl : null, { enabled: needsOwnFetch });
    const selectedRequirement = useMemo(
        () => listedRequirement ?? (needsOwnFetch && fetchedRequirement ? withTagColors(detailToListRow(fetchedRequirement, availableTags)) : null),
        [listedRequirement, needsOwnFetch, fetchedRequirement, withTagColors, availableTags]
    );
    const isSheetOpen = !!selectedRequirement;

    // Fetch linked tests for selected requirement
    const isRestoring = useIsRestoring();
    const linkedTestsQuery = useQuery({
        queryKey: [...REQUIREMENT_LINKED_TESTS_QUERY_KEY, selectedRequirement?.id],
        queryFn: () => selectedRequirement ? getLinkedTests(selectedRequirement.id) : [],
        enabled: !!selectedRequirement,
        staleTime: 0, // Always consider stale to ensure fresh data when tab is clicked
        refetchOnMount: 'always', // Always refetch when sheet is opened or tab is clicked
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
    });
    const linkedTests = linkedTestsQuery.data ?? [];
    const testsLoading = linkedTestsQuery.isPending && linkedTestsQuery.isFetching && !isRestoring;




    const handleRowClick = useCallback((row: Row<Requirement>) => {
        const params = new URLSearchParams(searchParams);
        params.set("id", row.original.id);
        router.push(`/requirements?${params.toString()}`, { scroll: false });
    }, [searchParams, router]);

    // Handle sheet close
    const handleSheetClose = useCallback(() => {
        const params = new URLSearchParams(searchParams);
        params.delete("id");
        const newUrl = params.toString() ? `/requirements?${params.toString()}` : "/requirements";
        router.push(newUrl, { scroll: false });
    }, [searchParams, router]);

    // Delete confirmation dialog state
    const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
    const [requirementToDelete, setRequirementToDelete] = useState<string | null>(null);
    const [isDeleting, setIsDeleting] = useState(false);

    // Handle delete - opens confirmation dialog
    const handleDeleteClick = useCallback((id: string) => {
        setRequirementToDelete(id);
        setDeleteDialogOpen(true);
    }, []);

    // Confirm and execute delete
    const handleConfirmDelete = useCallback(async () => {
        if (!requirementToDelete) return;
        setIsDeleting(true);
        try {
            await deleteMutation.mutateAsync(requirementToDelete);
            toast.success("Requirement deleted");
            handleSheetClose();
        } catch (error) {
            toast.error("Failed to delete requirement");
        } finally {
            setIsDeleting(false);
            setDeleteDialogOpen(false);
            setRequirementToDelete(null);
        }
    }, [requirementToDelete, deleteMutation, handleSheetClose]);

    // Handle edit - navigate to edit page
    const handleEdit = useCallback((id: string) => {
        router.push(`/requirements/edit/${id}`);
    }, [router]);



    // Format helpers
    const formatDate = (date: Date | string | null) => {
        if (!date) return "Not set";
        const d = new Date(date);
        return d.toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
        });
    };

    const formatRelativeDate = (date: Date | string | null) => {
        if (!date) return "Not set";
        try {
            const d = new Date(date);
            if (isNaN(d.getTime())) return "Invalid date";
            return formatDistanceToNow(d, { addSuffix: true });
        } catch {
            return "Invalid date";
        }
    };

    const testColumns = useMemo(() => createRequirementTestColumns({
        onView: (testId) => window.open(`/playground/${testId}`, '_blank'),
    }), []);

    // Don't render until mounted and cache is restored
    if (!isMounted || reqIsRestoring) {
        return (
            <div className="space-y-4">
                <DataTableSkeleton columns={6} rows={3} />
            </div>
        );
    }

    return (
        <div className="w-full max-w-full space-y-4 overflow-x-hidden">
            {/* Tabs sit beside the title, as on Runs, so the table keeps the page height. */}
            <Tabs value={activeTab} onValueChange={(tab) => { linkedSearch.done(); setActiveTab(tab); }} className="w-full">
                <PageHeader
                    title="Requirements"
                    icon={NAV.requirements.icon}
                    tone={NAV.requirements.tone}
                    titleAdornment={<PageHelp page="requirements" />}
                    description={stats?.total ? `${stats.coveragePercent}% covered by passing tests${stats.atRiskCount ? `, ${stats.atRiskCount} high priority at risk` : ""}` : "What your product must do, and the tests that prove it"}
                    actions={
                        <>
                            <TabsList>
                                <TabsTrigger value="requirements" className="gap-2">
                                    <Target className="h-4 w-4" />
                                    Requirements
                                </TabsTrigger>
                                <TabsTrigger value="documents" className="gap-2">
                                    <FileText className="h-4 w-4" />
                                    Documents
                                </TabsTrigger>
                            </TabsList>
                            {/* The first-run empty state carries its own create button. */}
                            {activeTab === "requirements" && (requirements.length > 0 || isLoading) ? (
                                <Button
                                    onClick={() => router.push("/requirements/new")}
                                    disabled={!canCreateRequirement}
                                    data-testid="create-requirement-button"
                                >
                                    <Plus className="h-4 w-4 mr-2" />
                                    Create requirement
                                </Button>
                            ) : null}
                        </>
                    }
                />

                <TabsContent value="requirements" className="mt-0 pt-4">
                    {error && requirements.length === 0 ? (
                        <ListErrorState title="Failed to fetch requirements" error={error} onRetry={() => refetch()} />
                    ) : (<>
                    <ListCapNote count={requirements.length} cap={REQUIREMENTS_LIST_CAP} />
                    <DataTable
                        key={linkedSearch.key}
                        initialSearch={linkedSearch.text}
                        columns={columns}
                        data={requirements}
                        isLoading={isLoading}
                        onRowClick={handleRowClick}
                        meta={{
                            onDeleteRequirement: handleDeleteClick,
                            onEditRequirement: handleEdit,
                            canEdit: canEditRequirement,
                            canDelete: canDeleteRequirement,
                        }}
                    />
                    </>)}
                </TabsContent>

                <TabsContent value="documents" className="mt-0 pt-4">
                    <DocumentsList canUpload={canCreateRequirement} canDelete={canDeleteRequirement} />
                </TabsContent>
            </Tabs>

            {/* Requirement Detail Sheet */}
            <FormSheet open={isSheetOpen} onOpenChange={(open) => !open && handleSheetClose()}>
                <FormSheetContent size="xl">
                    {selectedRequirement && (
                        <>
                            <FormSheetHeader>
                                <div className="flex flex-wrap items-center justify-between gap-3">
                                    <div className="min-w-48 flex-1 space-y-1.5">
                                        <FormSheetTitle>
                                            {selectedRequirement.title}
                                        </FormSheetTitle>
                                        <FormSheetDescription>Requirement details, coverage and linked tests</FormSheetDescription>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        {/* External Link */}
                                        {(selectedRequirement.externalUrl || selectedRequirement.externalId) && (
                                            <a
                                                href={selectedRequirement.externalUrl || "#"}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                onClick={(e) => e.stopPropagation()}
                                                title={selectedRequirement.externalProvider ? `Open in ${selectedRequirement.externalProvider}` : "Open external link"}
                                            >
                                                <Badge
                                                    variant="outline"
                                                    className="flex items-center gap-1.5 hover:bg-muted cursor-pointer font-normal text-xs py-0.5 h-8 px-3"
                                                >
                                                    <ExternalLink className={`h-3 w-3 ${ACTION_ICON.open}`} />
                                                    <span>{selectedRequirement.externalProvider || "External Link"}</span>
                                                </Badge>
                                            </a>
                                        )}
                                        {/* Edit Button */}
                                        {canEditRequirement && (
                                            <Button
                                                variant="outline"
                                                size="sm"
                                                onClick={() => router.push(`/requirements/edit/${selectedRequirement.id}`)}
                                            >
                                                <Pencil className={`h-4 w-4 mr-2 ${ACTION_ICON.edit}`} />
                                                Edit
                                            </Button>
                                        )}
                                        {canDeleteRequirement && (
                                            <Button
                                                variant="destructive"
                                                size="sm"
                                                onClick={() => handleDeleteClick(selectedRequirement.id)}
                                            >
                                                <Trash2 className="h-4 w-4 mr-1" />
                                                Delete
                                            </Button>
                                        )}
                                    </div>
                                </div>
                            </FormSheetHeader>

                            <FormSheetBody className="space-y-2">
                                {/* ID and Title Card */}
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 bg-card p-4 rounded-lg border border-border/40">
                                    <div className="space-y-1">
                                        <h3 className="text-xs font-medium text-muted-foreground">
                                            Requirement ID
                                        </h3>
                                        <div className="group relative">
                                            <UUIDField
                                                value={selectedRequirement.id}
                                                className="text-sm font-mono"
                                                onCopy={() => toast.success("ID copied to clipboard")}
                                            />
                                        </div>
                                    </div>
                                    <div className="space-y-1">
                                        <h3 className="text-xs font-medium text-muted-foreground">
                                            Title
                                        </h3>
                                        <p className="text-sm font-medium leading-tight [overflow-wrap:anywhere]">
                                            {selectedRequirement.title}
                                        </p>
                                    </div>
                                </div>

                                <Tabs defaultValue="details" className="mt-6">
                                    <TabsList className="grid w-full grid-cols-2">
                                        <TabsTrigger value="details">Details</TabsTrigger>
                                        <TabsTrigger value="tests">
                                            Linked Tests
                                            <code className="font-mono text-xs font-semibold px-2 py-0.5 bg-card rounded-sm ml-2">
                                                {selectedRequirement.linkedTestCount}
                                            </code>
                                        </TabsTrigger>
                                    </TabsList>

                                    <TabsContent value="details" className="py-2 space-y-4">
                                        {/* Status, Priority, Source Grid */}
                                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                            {/* Status */}
                                            <div className="space-y-2 bg-card p-4 rounded-lg border border-border/40">
                                                <div className="flex items-center gap-1">
                                                    <h3 className="text-xs font-medium text-muted-foreground">Coverage status</h3>
                                                    <InfoPopover
                                                        label="Coverage info"
                                                        title="Coverage status"
                                                        description="Coverage updates when jobs run. Single test runs from the playground do not affect coverage."
                                                        className="h-5 w-5"
                                                        align="start"
                                                    />
                                                </div>
                                                <div className="flex items-center space-x-2">
                                                    {(() => {
                                                        const status = statusConfig[selectedRequirement.coverageStatus];
                                                        const Icon = status.icon;
                                                        return (
                                                            <>
                                                                <Icon className={`h-5 w-5 ${status.color}`} />
                                                                <span className="text-sm font-medium">{status.label}</span>
                                                            </>
                                                        );
                                                    })()}
                                                </div>
                                            </div>

                                            {/* Priority */}
                                            <div className="space-y-2 bg-card p-4 rounded-lg border border-border/40">
                                                <h3 className="text-xs font-medium text-muted-foreground">Priority</h3>
                                                <div className="flex items-center space-x-2">
                                                    {(() => {
                                                        const priority = priorityConfig[selectedRequirement.priority as keyof typeof priorityConfig];
                                                        if (!priority) {
                                                            return <span className="text-sm text-muted-foreground">Not set</span>;
                                                        }
                                                        const Icon = priority.icon;
                                                        return (
                                                            <>
                                                                <Icon className={`h-5 w-5 ${priority.color}`} />
                                                                <span className="text-sm font-medium">{priority.label}</span>
                                                            </>
                                                        );
                                                    })()}
                                                </div>
                                            </div>

                                            {/* Source Document */}
                                            <div className="space-y-2 bg-card p-4 rounded-lg border border-border/40">
                                                <h3 className="text-xs font-medium text-muted-foreground">Source document</h3>
                                                {selectedRequirement.sourceDocumentName ? (
                                                    <div className="flex items-center gap-3">
                                                        <div className="w-8 h-8 rounded-lg bg-blue-500/10 flex items-center justify-center">
                                                            <FileText className="h-4 w-4 text-blue-500" />
                                                        </div>
                                                        <div>
                                                            <p className="text-sm font-medium truncate max-w-[150px]" title={selectedRequirement.sourceDocumentName}>
                                                                {selectedRequirement.sourceDocumentName}
                                                            </p>
                                                            {selectedRequirement.sourceSection && (
                                                                <p className="text-xs text-muted-foreground">
                                                                    Section: {selectedRequirement.sourceSection}
                                                                </p>
                                                            )}
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <div className="flex items-center h-8">
                                                        <span className="text-sm text-muted-foreground italic">None linked</span>
                                                    </div>
                                                )}
                                            </div>
                                        </div>

                                        {/* Description */}
                                        <div className="space-y-2 bg-card p-4 rounded-lg border border-border/40">
                                            <h3 className="text-xs font-medium text-muted-foreground">Description</h3>
                                            <p className="text-sm text-muted-foreground whitespace-pre-wrap leading-relaxed">
                                                {selectedRequirement.description || "No description provided"}
                                            </p>
                                        </div>



                                        {/* Create Test Section */}
                                        <div className="space-y-3 bg-card p-4 rounded-lg border border-border/40">
                                            <div className="flex items-center gap-1">
                                                <h3 className="text-xs font-medium text-muted-foreground flex items-center gap-2">
                                                    <Plus className="h-3 w-3" /> Create test
                                                </h3>
                                                <InfoPopover
                                                    label="Create test info"
                                                    title="How to create tests"
                                                    description="Select a test type below to open the Playground with this requirement pre-loaded."
                                                    className="h-5 w-5"
                                                    items={[
                                                        { icon: Chrome, iconClassName: "text-type-sky", title: "Browser tests", description: "Use the Playwright Recorder to capture real user interactions for reliable, accurate tests." },
                                                        { icon: Sparkles, iconClassName: "text-ai", title: "API, database, custom & performance", description: "AI generates a prompt from this requirement. Review, customize, and generate your test script." },
                                                    ]}
                                                >
                                                    <p className="border-t pt-2 text-xs text-muted-foreground">
                                                        Tests saved from the Playground are automatically linked to this requirement.
                                                    </p>
                                                </InfoPopover>
                                            </div>
                                            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                                                <button
                                                    onClick={() => router.push(`/playground?scriptType=browser&requirementId=${selectedRequirement.id}`)}
                                                    className={`group flex flex-col items-center gap-2 p-4 rounded-lg border border-border/60 bg-background hover:bg-accent ${TYPE_HOVER_BORDER[typeTone("test", "browser")]} transition-all duration-200`}
                                                >
                                                    <div className={`p-2.5 rounded-lg ${TYPE_CHIP[typeTone("test", "browser")]} transition-colors`}>
                                                        <Chrome className="h-5 w-5" />
                                                    </div>
                                                    <span className="text-xs font-medium text-foreground">Browser</span>
                                                </button>
                                                <button
                                                    onClick={() => router.push(`/playground?scriptType=api&requirementId=${selectedRequirement.id}`)}
                                                    className={`group flex flex-col items-center gap-2 p-4 rounded-lg border border-border/60 bg-background hover:bg-accent ${TYPE_HOVER_BORDER[typeTone("test", "api")]} transition-all duration-200`}
                                                >
                                                    <div className={`p-2.5 rounded-lg ${TYPE_CHIP[typeTone("test", "api")]} transition-colors`}>
                                                        <ArrowLeftRight className="h-5 w-5" />
                                                    </div>
                                                    <span className="text-xs font-medium text-foreground">API</span>
                                                </button>
                                                <button
                                                    onClick={() => router.push(`/playground?scriptType=database&requirementId=${selectedRequirement.id}`)}
                                                    className={`group flex flex-col items-center gap-2 p-4 rounded-lg border border-border/60 bg-background hover:bg-accent ${TYPE_HOVER_BORDER[typeTone("test", "database")]} transition-all duration-200`}
                                                >
                                                    <div className={`p-2.5 rounded-lg ${TYPE_CHIP[typeTone("test", "database")]} transition-colors`}>
                                                        <Database className="h-5 w-5" />
                                                    </div>
                                                    <span className="text-xs font-medium text-foreground">Database</span>
                                                </button>
                                                <button
                                                    onClick={() => router.push(`/playground?scriptType=custom&requirementId=${selectedRequirement.id}`)}
                                                    className={`group flex flex-col items-center gap-2 p-4 rounded-lg border border-border/60 bg-background hover:bg-accent ${TYPE_HOVER_BORDER[typeTone("test", "custom")]} transition-all duration-200`}
                                                >
                                                    <div className={`p-2.5 rounded-lg ${TYPE_CHIP[typeTone("test", "custom")]} transition-colors`}>
                                                        <SquareFunction className="h-5 w-5" />
                                                    </div>
                                                    <span className="text-xs font-medium text-foreground">Custom</span>
                                                </button>
                                                <button
                                                    onClick={() => router.push(`/playground?scriptType=agent&requirementId=${selectedRequirement.id}`)}
                                                    className={`group flex flex-col items-center gap-2 p-4 rounded-lg border border-border/60 bg-background hover:bg-accent ${TYPE_HOVER_BORDER[typeTone("test", "agent")]} transition-all duration-200`}
                                                >
                                                    <div className={`p-2.5 rounded-lg ${TYPE_CHIP[typeTone("test", "agent")]} transition-colors`}>
                                                        <Bot className="h-5 w-5" />
                                                    </div>
                                                    <span className="text-xs font-medium text-foreground">Agent</span>
                                                </button>
                                                <button
                                                    onClick={() => router.push(`/playground?scriptType=performance&requirementId=${selectedRequirement.id}`)}
                                                    className={`group flex flex-col items-center gap-2 p-4 rounded-lg border border-border/60 bg-background hover:bg-accent ${TYPE_HOVER_BORDER[typeTone("test", "performance")]} transition-all duration-200`}
                                                >
                                                    <div className={`p-2.5 rounded-lg ${TYPE_CHIP[typeTone("test", "performance")]} transition-colors`}>
                                                        <K6Logo className="h-5 w-5" />
                                                    </div>
                                                    <span className="text-xs font-medium text-foreground">Performance</span>
                                                </button>
                                            </div>
                                        </div>





                                        {/* Stats - Grid specific to Requirements */}
                                        <div className="grid grid-cols-3 gap-4">
                                            <div className="space-y-0.5 bg-card p-4 rounded-lg border border-border/40 text-center">
                                                <div className="text-2xl font-bold text-primary">
                                                    {selectedRequirement.linkedTestCount}
                                                </div>
                                                <div className="text-xs text-muted-foreground">Linked Tests</div>
                                            </div>
                                            <div className="space-y-0.5 bg-card p-4 rounded-lg border border-border/40 text-center">
                                                <div className="text-2xl font-bold text-success">
                                                    {selectedRequirement.passedTestCount}
                                                </div>
                                                <div className="text-xs text-muted-foreground">Passed</div>
                                            </div>
                                            <div className="space-y-0.5 bg-card p-4 rounded-lg border border-border/40 text-center">
                                                <div className="text-2xl font-bold text-failure">
                                                    {selectedRequirement.failedTestCount}
                                                </div>
                                                <div className="text-xs text-muted-foreground">Failed</div>
                                            </div>
                                        </div>



                                        {/* Timestamps */}
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                            <div className="space-y-0.5 bg-card p-4 rounded-lg border border-border/40">
                                                <h3 className="text-xs font-medium text-muted-foreground">Created</h3>
                                                <div>
                                                    <p className="text-sm">
                                                        {formatDate(selectedRequirement.createdAt)}
                                                    </p>
                                                    <p className="text-xs text-muted-foreground flex items-center">
                                                        <CalendarIcon className="h-3 w-3 mr-1" />
                                                        {formatRelativeDate(selectedRequirement.createdAt)}
                                                    </p>
                                                </div>
                                            </div>
                                            <div className="space-y-0.5 bg-card p-4 rounded-lg border border-border/40">
                                                <h3 className="text-xs font-medium text-muted-foreground">Updated</h3>
                                                <div>
                                                    <p className="text-sm">
                                                        {selectedRequirement.updatedAt ? formatDate(selectedRequirement.updatedAt) : "Not updated"}
                                                    </p>
                                                    <p className="text-xs text-muted-foreground flex items-center">
                                                        <ClockIcon className="h-3 w-3 mr-1" />
                                                        {selectedRequirement.updatedAt ? formatRelativeDate(selectedRequirement.updatedAt) : "NA"}
                                                    </p>
                                                </div>
                                            </div>
                                        </div>
                                    </TabsContent>

                                    <TabsContent value="tests" className="space-y-4 mt-0">
                                        <div className="flex items-center justify-between">

                                        </div>

                                        {testsLoading ? (
                                            <SupercheckLoading className="py-12" />
                                        ) : linkedTestsQuery.isError && !linkedTestsQuery.data ? (
                                            <ListErrorState title="Linked tests could not be loaded" onRetry={() => void linkedTestsQuery.refetch()} />
                                        ) : linkedTests.length === 0 ? (
                                            <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
                                                <FileText className="h-12 w-12 mb-4" />
                                                <p className="text-lg font-medium">No tests linked</p>
                                                <p className="text-sm">Link tests to this requirement to see them here.</p>
                                            </div>
                                        ) : (
                                            <RequirementTestDataTable
                                                columns={testColumns}
                                                data={linkedTests}
                                                onRowClick={(id) => window.open(`/playground/${id}`, '_blank')}
                                            />
                                        )}
                                    </TabsContent>
                                </Tabs>
                            </FormSheetBody>
                        </>
                    )}
                </FormSheetContent>
            </FormSheet>

            {/* Link Tests Dialog Removed from here */}

            {/* Delete Confirmation Dialog */}
            <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete requirement?</AlertDialogTitle>
                        <AlertDialogDescription>
                            This will permanently delete this requirement and unlink all associated tests.
                            This action cannot be undone.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={handleConfirmDelete}
                            disabled={isDeleting}
                            className={buttonVariants({ variant: "destructive" })}
                        >
                            {isDeleting ? "Deleting..." : "Delete"}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div >
    );
}
