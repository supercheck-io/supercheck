"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { Boxes, Network, RotateCw } from "lucide-react";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSreServiceMap } from "@/hooks/use-sre";

// React Flow and the layout library load only when the map is opened.
const ServiceMapCanvas = dynamic(
  () => import("@/components/sre/services/service-map-canvas").then((m) => m.ServiceMapCanvas),
  { ssr: false, loading: () => <Skeleton className="h-full w-full" /> },
);

/** Fills the space left in the page on desktop; a fixed share of the screen on phones, so the page still scrolls. */
const FRAME = "relative h-[65dvh] min-h-[420px] w-full min-w-0 overflow-hidden rounded-lg border bg-muted/20 lg:h-auto lg:flex-1";

export function ServiceMap({ canUpdate }: { canUpdate: boolean }) {
  const query = useSreServiceMap();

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
        className="min-h-[420px]"
        title="No active services"
        description="The map shows active services and how they depend on each other. Archived services are left out."
        icon={<Boxes className="h-10 w-10" />}
        action={<ListLink label="Back to the list" />}
      />
    );
  }

  if (graph.edges.length === 0) {
    const first = graph.nodes[0];
    return (
      <DashboardEmptyState
        className="min-h-[420px]"
        title="No dependencies yet"
        description={
          canUpdate
            ? "Open a service, go to its Dependencies tab and add the services it depends on. Approved AI suggestions show up here too."
            : "No dependencies have been added between these services. Ask a project editor or administrator to add them on each service's Dependencies tab."
        }
        icon={<Network className="h-10 w-10" />}
        action={
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button asChild>
              <Link href={`/services/${first.id}?tab=dependencies`}>
                {canUpdate ? `Add dependencies to ${first.name}` : `View ${first.name} dependencies`}
              </Link>
            </Button>
            <ListLink label="Back to the list" />
          </div>
        }
      />
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <p>
          {graph.nodes.length} {graph.nodes.length === 1 ? "service" : "services"}, {graph.edges.length}{" "}
          {graph.edges.length === 1 ? "dependency" : "dependencies"}. Arrows point to the service depended on.{" "}
          <Link href="/services" className="text-foreground underline underline-offset-4 hover:no-underline">
            Use the list
          </Link>{" "}
          for a text version.
        </p>
        <ul className="flex items-center gap-4" aria-label="Incident colours">
          <li className="flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2.5 rounded-full bg-failure" />
            Critical or high incident
          </li>
          <li className="flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2.5 rounded-full bg-warning" />
            Other open incident
          </li>
        </ul>
      </div>
      <div className={FRAME} data-testid="service-map-canvas">
        <ServiceMapCanvas graph={graph} />
      </div>
    </div>
  );
}

function ListLink({ label }: { label: string }) {
  return (
    <Button asChild variant="outline">
      <Link href="/services">{label}</Link>
    </Button>
  );
}

function MapUnavailable({ message, onRetry, retrying }: { message: string; onRetry: () => void; retrying: boolean }) {
  return (
    <DashboardEmptyState
      className="min-h-[420px]"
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
