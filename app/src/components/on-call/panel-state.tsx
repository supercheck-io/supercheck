import type { ReactNode } from "react";

import { ListErrorState } from "@/components/shared/list-states";
import { Skeleton } from "@/components/ui/skeleton";

/** Loading and error of one on-call view. A failed refresh keeps showing the data it already has. */
export function PanelState<T>({ query, what, children }: {
  query: { data: T | undefined; error: Error | null; refetch: () => unknown };
  what: string;
  children: (data: T) => ReactNode;
}) {
  if (query.data) return children(query.data);
  if (query.error) return <ListErrorState title={`${what} could not be loaded`} error={query.error} onRetry={() => void query.refetch()} />;
  return (
    <div className="space-y-2" aria-busy="true" role="status" aria-label={`Loading ${what.toLowerCase()}`}>
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-full" />
    </div>
  );
}
