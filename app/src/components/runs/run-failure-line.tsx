import type { ReactNode } from "react";
import Link from "next/link";
import { CircleX, Code, FileWarning, RotateCw, Siren } from "lucide-react";

import { RunAgainButton } from "@/components/command-center/run-again-button";
import { IconFact } from "@/components/shared/icon-fact";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ACTION_ICON } from "@/lib/action-icons";
import { loadRunFailure } from "@/lib/run-failure";

function Line({ busy, buttons, facts, actions }: { busy?: boolean; /** The view has buttons, whether or not this run has any. */ buttons: boolean; facts: ReactNode; actions?: ReactNode }) {
  return (
    <section
      aria-label="Why this run failed"
      aria-busy={busy}
      data-testid="run-failure-line"
      // On a phone: room for three facts (and the buttons), so the report stays where it is when the line fills in.
      className={`mt-3 flex flex-col gap-3 rounded-lg border border-failure/30 bg-failure/5 px-3 py-2 md:min-h-0 md:flex-row md:items-center md:gap-x-6 ${buttons ? "min-h-48.5" : "min-h-37.5"}`}
    >
      {/* Two lines of text at most beside each other, so the report keeps its height. */}
      <dl className="flex min-w-0 flex-1 flex-col gap-3 md:min-h-14 md:flex-row md:items-center md:gap-x-6">{facts}</dl>
      {actions && <div className="flex shrink-0 gap-2 *:flex-1">{actions}</div>}
    </section>
  );
}

export function RunFailureLineSkeleton({ actions = true }: { actions?: boolean }) {
  return (
    <Line
      busy
      buttons={actions}
      facts={
        <>
          <IconFact icon={CircleX} tone="text-failure" label="What broke" className="md:w-1/4"><Skeleton className="my-0.5 h-4 w-full max-w-48" /></IconFact>
          <IconFact icon={FileWarning} tone="text-warning" label="Why" className="md:flex-1"><span className="sr-only">Reading the report</span><Skeleton className="my-0.5 h-4 w-full max-w-80" /></IconFact>
        </>
      }
      actions={actions && <><Skeleton className="h-8 md:w-24" /><Skeleton className="h-8 md:w-24" /></>}
    />
  );
}

/** One line on a failed run: the first test that failed, why, the open incident of its job, and what to do next. */
export async function RunFailureLine({ runId, actions = true }: { runId: string; /** False in the notification view, which belongs to no open project. */ actions?: boolean }) {
  const failure = await loadRunFailure(runId);
  if (!failure) return null;
  const { title, count, reason, line, test, previous, incidents: [incident, ...others], runAgain } = failure;
  const what = title ?? (reason ? "The whole run" : "Not known");
  // The saved test is the file, as people know it.
  const where = line && (test && test.title !== title ? `line ${line} of ${test.title}` : `line ${line}`);
  const details = [where, previous && `${previous === "passed" ? "passed" : "also failed"} the time before`].filter(Boolean).join(", ");
  const why = reason ?? "The reason could not be read.";
  const who = incident && `${incident.assignee?.name ?? "Nobody"} has it`;
  return (
    <Line
      buttons={actions}
      facts={
        <>
          <IconFact icon={CircleX} tone="text-failure" label={<>What broke{count && <>, {count.failed} of {count.total}<span className="sr-only"> tests failed</span></>}</>} className="md:max-w-1/4">
            <span className="line-clamp-2 font-medium" title={what}>{what}</span>
          </IconFact>
          <IconFact icon={FileWarning} tone="text-warning" label={<span className="line-clamp-2 md:line-clamp-1" title={details || undefined}>Why{details && `: ${details}`}</span>} className="md:flex-1">
            <span className="line-clamp-3 md:line-clamp-2" title={why}>{why}</span>
          </IconFact>
          {incident && (
            <IconFact icon={Siren} tone="text-respond" label={`${incident.severity.toUpperCase()} incident open${others.length ? `, ${others.length} more` : ""}`} className="md:max-w-48 md:shrink-0">
              {actions
                ? <Link href={`/incidents/${incident.id}`} title={incident.title} className="line-clamp-2 rounded-sm underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><span className="sr-only">Open incident {incident.title}: </span>{who}</Link>
                : <span className="line-clamp-2" title={incident.title}>{who}</span>}
            </IconFact>
          )}
        </>
      }
      actions={
        actions && (test || runAgain) && (
          <>
            {test && <Button size="sm" variant="outline" asChild><Link href={`/playground/${test.id}`}><Code aria-hidden="true" className={`h-4 w-4 ${ACTION_ICON.open}`} />Open test</Link></Button>}
            {runAgain && <RunAgainButton {...runAgain} icon={<RotateCw aria-hidden="true" className={`h-4 w-4 ${ACTION_ICON.run}`} />} />}
          </>
        )
      }
    />
  );
}
