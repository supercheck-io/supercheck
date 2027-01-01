"use client";

import { useState } from "react";
import Link from "next/link";
import { BarChart3 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/shared/page-header";
import { PageHelp } from "@/components/shared/page-help";
import { NewIncidentAction } from "@/components/sre/incidents/new-incident-action";
import { SreIncidentsList } from "@/components/sre/incidents/sre-incidents-list";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { useLinkedSearch } from "@/hooks/use-linked-search";
import { useSreIncidents } from "@/hooks/use-sre";
import { NAV } from "@/lib/nav-areas";

function IncidentsTab() {
  const [scope, setScope] = useState<"active" | "all">("active");
  const query = useSreIncidents(scope);
  const linkedSearch = useLinkedSearch();

  if (!query.data) {
    if (query.isPending) {
      return (
        <SupercheckLoading
          className="min-h-72"
          message="Loading incidents..."
        />
      );
    }

    return (
      <SreIncidentsList
        incidents={[]}
        loadError={
          query.error instanceof Error
            ? query.error.message
            : "Failed to load incidents"
        }
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }

  return (
    <SreIncidentsList
      key={linkedSearch.key}
      initialSearch={linkedSearch.text}
      incidents={query.data.incidents}
      loadError={query.data.success ? null : query.data.error}
      currentUserId={query.data.success ? query.data.currentUserId : null}
      truncated={query.data.success && query.data.truncated}
      hasIncidents={query.data.success ? query.data.hasIncidents : false}
      onScopeChange={setScope}
      loadingScope={query.isPlaceholderData}
      onRetry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  );
}

export function SreIncidentsPageClient() {
  return (
    <div className="w-full max-w-full space-y-4">
      <PageHeader
        title="Incidents"
        icon={NAV.incidents.icon}
        tone={NAV.incidents.tone}
        description="Problems that need someone, from the first alert to the fix"
        titleAdornment={<PageHelp page="incidents" />}
        actions={
          <div
            className="flex flex-wrap items-center gap-2"
            data-testid="incident-header-actions"
          >
            <Button asChild type="button" variant="outline" className="h-8">
              <Link href="/incidents/analytics">
                <BarChart3 className="h-4 w-4" />
                Trends
              </Link>
            </Button>
            <NewIncidentAction />
          </div>
        }
      />
      <IncidentsTab />
    </div>
  );
}
