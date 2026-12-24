"use client";

import { SreIncidentAnalytics } from "@/components/sre/incidents/sre-incident-analytics";
import { PageErrorState } from "@/components/shared/page-error-state";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { useSreIncidentAnalytics } from "@/hooks/use-sre";

export function SreIncidentAnalyticsPageClient() {
  const query = useSreIncidentAnalytics();

  if (query.data?.success) {
    return <SreIncidentAnalytics analytics={query.data.analytics} />;
  }

  if (query.isPending) {
    return (
      <SupercheckLoading
        className="min-h-72"
        message="Loading incident trends..."
      />
    );
  }

  return (
    <PageErrorState
      noun="trend report"
      message={
        query.data?.error ??
        (query.error instanceof Error ? query.error.message : "Failed to load incident trends")
      }
      backHref="/incidents"
      backLabel="Back to incidents"
      onRetry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  );
}
