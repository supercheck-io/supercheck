"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { CircleCheck, X } from "lucide-react";

import { IconFact } from "@/components/shared/icon-fact";
import { Button } from "@/components/ui/button";
import { useJobPermissions, useMonitorPermissions } from "@/hooks/use-rbac-permissions";
import type { Test } from "./schema";

/** The address of the list right after a new test was saved. */
export const savedTestUrl = (testId: string) => `/tests?saved=${testId}`;

/** After a new test is saved: it does not run by itself yet, and how to change that. */
export function SavedTestNote({ tests }: { tests: Test[] }) {
  const router = useRouter();
  const savedId = useSearchParams().get("saved");
  const { canCreateJob } = useJobPermissions();
  const { canCreateMonitor } = useMonitorPermissions();
  // Only a test of this project is in the list.
  const test = savedId ? tests.find(({ id }) => id === savedId) : undefined;
  if (!test) return null;
  const performance = test.type === "performance";

  return (
    <section aria-label="Saved test" data-testid="saved-test-note" className="relative flex flex-col gap-3 rounded-lg border border-success/30 bg-success/5 px-4 py-3 lg:flex-row lg:items-center lg:gap-x-7 lg:pr-12">
      <div className="min-w-0 pr-8 lg:max-w-sm lg:pr-0">
        <IconFact plain icon={CircleCheck} tone="text-success" label="Saved">
          <span className="line-clamp-2">{test.title}</span>
        </IconFact>
      </div>
      <p className="min-w-0 text-sm lg:flex-1">
        It runs only when someone presses Run.{canCreateJob && " Put it on a schedule to hear about it when it fails."}
      </p>
      {(canCreateJob || canCreateMonitor) && (
        <div className="flex flex-wrap gap-2">
          {canCreateJob && (
            <Button asChild size="sm" className="max-sm:w-full">
              <Link href={`/jobs/create/${performance ? "k6" : "playwright"}?test=${test.id}`}>Run it on a schedule</Link>
            </Button>
          )}
          {canCreateMonitor && !performance && (
            <Button asChild size="sm" variant="outline" className="max-sm:w-full">
              <Link href={`/monitors/create?type=synthetic_test&fromTest=${test.id}`}>Use it as a monitor</Link>
            </Button>
          )}
        </div>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Close this message"
        className="absolute right-2 top-2 h-8 w-8 lg:top-1/2 lg:-translate-y-1/2"
        onClick={() => router.replace("/tests", { scroll: false })}
      >
        <X className="h-4 w-4" />
      </Button>
    </section>
  );
}
