import Link from "next/link";
import { CircleCheck, X } from "lucide-react";

import { IconFact } from "@/components/shared/icon-fact";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useJobPermissions, useMonitorPermissions } from "@/hooks/use-rbac-permissions";
import type { Test } from "./schema";

/** After a new test is saved: it does not run by itself, so offer a job or a monitor. */
export function SavedTestOffer({ test, loading, onClose }: { test?: Test; loading: boolean; onClose: () => void }) {
  const { canCreateJob } = useJobPermissions();
  const { canCreateMonitor } = useMonitorPermissions();
  if (!test && !loading) return null;
  // Going back here after making the job or monitor: one already uses the test.
  if (test?.lastResult?.used) return null;
  const performance = test?.type === "performance";

  return (
    <section
      aria-label="Test saved"
      className="relative flex flex-col gap-3 rounded-lg border border-success/30 bg-success/5 py-3 pl-4 pr-12 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-7"
    >
      <IconFact plain icon={CircleCheck} tone="text-success" label="Saved">
        {test?.title ?? "Your test"}
      </IconFact>
      <p className="min-w-0 flex-1 text-sm max-sm:-mr-8 sm:min-w-60">
        It runs only when someone presses Run.{canCreateJob && " Put it on a schedule to hear about it when it fails."}
      </p>
      <div className="flex flex-col gap-2 max-sm:-mr-8 sm:flex-row">
        {!test ? (
          <Skeleton className="h-9 w-full sm:w-44" />
        ) : (
          <>
            {canCreateJob && (
              <Button asChild>
                <Link href={`/jobs/create/${performance ? "k6" : "playwright"}?test=${test.id}`}>Run it on a schedule</Link>
              </Button>
            )}
            {canCreateMonitor && !performance && (
              <Button asChild variant="outline">
                <Link href={`/monitors/create?type=synthetic_test&fromTest=${test.id}`}>Use it as a monitor</Link>
              </Button>
            )}
          </>
        )}
      </div>
      <Button variant="ghost" size="icon" className="absolute right-2 top-2 sm:top-1/2 sm:-translate-y-1/2" aria-label="Close" onClick={onClose}>
        <X className="h-4 w-4" />
      </Button>
    </section>
  );
}
