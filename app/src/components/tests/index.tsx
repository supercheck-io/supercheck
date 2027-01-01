"use client";

import { columns } from "./columns";
import { DataTable } from "./data-table";
import { DataTableSkeleton } from "@/components/ui/data-table-skeleton";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { useRouter } from "next/navigation";
import { Test } from "./schema";
import { Row } from "@tanstack/react-table";
import { useLinkedSearch } from "@/hooks/use-linked-search";
import { useTests } from "@/hooks/use-tests";
import { ListCapNote, ListErrorState } from "@/components/shared/list-states";
import { PageHeader } from "@/components/shared/page-header";
import { PageHelp } from "@/components/shared/page-help";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { Button } from "@/components/ui/button";
import { useTestPermissions } from "@/hooks/use-rbac-permissions";
import { NAV } from "@/lib/nav-areas";
import { SavedTestOffer } from "./saved-test-offer";
import { Plus } from "lucide-react";

// GET /api/tests returns at most this many rows and the list has no pagination.
const TESTS_LIST_CAP = 200;

export default function Tests({ savedTestId }: { savedTestId?: string }) {
  const isMounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );
  const router = useRouter();
  const { canCreateTest } = useTestPermissions();
  const linkedSearch = useLinkedSearch();

  // Use React Query hook for tests data (cached, handles loading/error)
  // This ensures cache key matches DataPrefetcher for instant renders
  const {
    tests: rawTests,
    isLoading,
    isFetching,
    isRestoring,
    error,
    invalidate,
  } = useTests({ include: "flaky,lastResult" });

  // Transform tests data with memoization to match local Test schema
  const tests = useMemo<Test[]>(() => {
    if (!rawTests || rawTests.length === 0) return [];

    return rawTests.map((test) => ({
      ...test,
      title: test.title || test.name,
      priority: (test as unknown as { priority?: string }).priority || "medium",
      description: test.description || null,
      createdAt: test.createdAt ?? undefined,
      updatedAt: test.updatedAt ?? undefined,
    })) as Test[];
  }, [rawTests]);

  const handleRowClick = useCallback(
    (row: Row<Test>) => {
      const test = row.original;
      router.push(`/playground/${test.id}`);
    },
    [router]
  );

  const onTestDeleted = useCallback(() => {
    // Invalidate React Query cache to refresh tests list after deletion
    invalidate();
  }, [invalidate]);

  // Don't render until mounted and cache is restored
  if (!isMounted || isRestoring) {
    return (
      <div className="space-y-4">
        <DataTableSkeleton columns={5} rows={3} />
      </div>
    );
  }

  if (error && tests.length === 0) {
    return <ListErrorState title="Failed to fetch tests" error={error} onRetry={() => invalidate()} />;
  }

  const isEmpty = !isLoading && tests.length === 0;
  const createButton = (
    <Button
      disabled={!canCreateTest}
      data-testid="create-test-button"
      onClick={() => router.push("/tests/create")}
    >
      <Plus className="h-4 w-4 mr-2" />
      Create test
    </Button>
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title="Tests"
        icon={NAV.tests.icon}
        tone={NAV.tests.tone}
        description="Scripts that check your app works the way users use it"
        titleAdornment={<PageHelp page="tests" />}
        actions={isEmpty ? undefined : createButton}
      />
      <ListCapNote count={tests.length} cap={TESTS_LIST_CAP} />
      {savedTestId && (
        <SavedTestOffer test={tests.find(({ id }) => id === savedTestId)} loading={isLoading || isFetching} onClose={() => router.replace("/tests")} />
      )}
      {isEmpty ? (
        <DashboardEmptyState
          className="min-h-[420px]"
          title="No tests yet"
          description={
            canCreateTest
              ? "Create a test to check your app in a real browser, an API or a performance run."
              : "Tests check your app in a real browser, an API or a performance run. Ask a project editor or administrator to create one."
          }
          icon={<NAV.tests.icon className="h-10 w-10" />}
          action={canCreateTest ? createButton : undefined}
        />
      ) : (
        <DataTable
          key={linkedSearch.key}
          initialSearch={linkedSearch.text}
          columns={columns}
          data={tests}
          isLoading={isLoading}
          onRowClick={handleRowClick}
          meta={{
            onDeleteTest: onTestDeleted,
          }}
        />
      )}
    </div>
  );
}
