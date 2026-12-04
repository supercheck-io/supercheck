"use client";

import dynamic from "next/dynamic";
import { useEffect } from "react";
import Link from "next/link";
import { Boxes, Network, RotateCw } from "lucide-react";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSreServiceMap } from "@/hooks/use-sre";

// React Flow and the layout library load only when the map is opened.
const loadCanvas = () => import("@/components/sre/services/service-map-canvas").then((m) => m.ServiceMapCanvas);
const ServiceMapCanvas = dynamic(loadCanvas, { ssr: false, loading: () => <Skeleton className="h-full w-full" /> });

/** Fills the space left in the page on desktop; a fixed share of the screen on phones, so the page still scrolls. */
const FRAME = "relative h-[65dvh] min-h-[420px] w-full min-w-0 overflow-hidden rounded-lg border bg-muted/20 lg:h-auto lg:flex-1";

// Same severity colours as incident badges (SEVERITY_TONES).
const LEGEND = [
  { label: "SEV1 incident", dot: "bg-failure" },
  { label: "SEV2 or SEV3", dot: "bg-warning" },
  { label: "SEV4", dot: "bg-muted-foreground" },
];

const EMPTY = "min-h-[420px] lg:flex-1";

export function ServiceMap({ canUpdate }: { canUpdate: boolean }) {
  const query = useSreServiceMap();
  // Fetch the map code while the data loads, not after it arrives.
  useEffect(() => {
    // next/dynamic retries a failed chunk on render; this early fetch only needs to not throw.
    loadCanvas().catch(() => {});
  }, []);

  if (!query.data) {
    if (query.isPending) return <Skeleton className={FRAME} data-testid="service-map-loading" />;
    return <MapUnavailable message="Failed to load the service map" onRetry={() => void query.refetch()} retrying={query.isFetching} />;
  }
  if (!query.data.success) {
    return <MapUnavailable message={query.data.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />;
  }

  const { graph } = query.data;
  if (graph.nodes.length === 0) {
    return (
      <DashboardEmptyState
        className={EMPTY}
        title="No active services"
        description="The map shows active services and how they depend on each other. Archived services are left out."
        icon={<Boxes className="h-10 w-10" />}
      />
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      {query.isRefetchError && (
        <Alert variant="warning" data-testid="service-map-refresh-error">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Could not refresh the map. Dependencies and incidents may be out of date.
            <Button variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {graph.edges.length === 0 && <NoDependenciesHint first={graph.nodes[0]} canUpdate={canUpdate} />}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <p>
          {graph.nodes.length} {graph.nodes.length === 1 ? "service" : "services"}, {graph.edges.length}{" "}
          {graph.edges.length === 1 ? "dependency" : "dependencies"}. Arrows point to the service depended on.{" "}
          <Link href="/services" className="text-foreground underline underline-offset-4 hover:no-underline">
            Use the list
          </Link>{" "}
          for a text version.
        </p>
        <ul className="flex flex-wrap items-center gap-x-4 gap-y-1" aria-label="Open incident severity">
          {LEGEND.map(({ label, dot }) => (
            <li key={label} className="flex items-center gap-1.5">
              <span aria-hidden="true" className={`size-2.5 rounded-full ${dot}`} />
              {label}
            </li>
          ))}
        </ul>
      </div>
      <div className={FRAME} data-testid="service-map-canvas">
        <ServiceMapCanvas graph={graph} />
      </div>
    </div>
  );
}

function MapUnavailable({ message, onRetry, retrying }: { message: string; onRetry: () => void; retrying: boolean }) {
  return (
    <DashboardEmptyState
      className={EMPTY}
      title="Service map unavailable"
      description={message}
      icon={<Network className="h-10 w-10" />}
      action={
        <Button variant="outline" onClick={onRetry} disabled={retrying}>
          <RotateCw className="mr-2 h-4 w-4" />
          Try again
        </Button>
      }
    />
  );
}

/** Services but no dependencies: the nodes still show, with a pointer to where dependencies are added. */
function NoDependenciesHint({ first, canUpdate }: { first: { id: string; name: string }; canUpdate: boolean }) {
  return (
    <Alert data-testid="service-map-no-dependencies">
      <Network aria-hidden="true" />
      <AlertDescription className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span>
          <span className="font-medium text-foreground">No dependencies yet.</span>{" "}
          {canUpdate
            ? "Open a service's Dependencies tab to add the services it depends on. Approved AI suggestions show up here too."
            : "Ask a project editor or administrator to add them on each service's Dependencies tab."}
        </span>
        <Button asChild variant="outline" size="sm">
          <Link href={`/services/${first.id}?tab=dependencies`}>
            {canUpdate ? `Add dependencies to ${first.name}` : `View ${first.name} dependencies`}
          </Link>
        </Button>
      </AlertDescription>
    </Alert>
  );
}
