"use client";

import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { useJobContext } from "@/components/jobs/job-context";
import { runErrorMessage } from "@/components/jobs/run-error-message";
import { Button } from "@/components/ui/button";
import { DASHBOARD_QUERY_KEY } from "@/hooks/use-dashboard";
import { useProjectContext } from "@/hooks/use-project-context";
import { RUNS_QUERY_KEY } from "@/hooks/use-runs";
import { formatBillingBlockedMessage } from "@/lib/billing-errors";
import { PROJECT_HEADER } from "@/lib/project-header";

/** Runs the job with the tests it has now. The job toast then follows the run. */
export function RunAgainButton({ jobId, jobName, icon }: { jobId: string; jobName: string; icon?: ReactNode }) {
  const { projectId } = useProjectContext();
  const { startJobRun, isJobRunning } = useJobContext();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const running = pending || isJobRunning(jobId);

  const run = async () => {
    const headers = { "Content-Type": "application/json", ...(projectId ? { [PROJECT_HEADER]: projectId } : {}) };
    setPending(true);
    try {
      const job = await fetch(`/api/jobs/${jobId}`, { cache: "no-store", headers });
      const tests = job.ok ? ((await job.json()) as { tests?: Array<{ id: string; name?: string }> }).tests : undefined;
      if (!tests?.length) throw new Error(job.ok ? "This job has no tests." : "The job could not be read. Try again.");
      const response = await fetch("/api/jobs/run", { method: "POST", cache: "no-store", headers, body: JSON.stringify({ jobId, tests: tests.map(({ id, name = "" }) => ({ id, name, title: name })), trigger: "manual" }) });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(response.status === 402 ? formatBillingBlockedMessage(runErrorMessage(text)) : runErrorMessage(text));
      }
      const { runId } = (await response.json()) as { runId?: string };
      if (runId) startJobRun(runId, jobId, jobName);
      void queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: DASHBOARD_QUERY_KEY });
    } catch (error) {
      toast.error("The job did not start", { description: error instanceof Error ? error.message : "Try again." });
    } finally {
      setPending(false);
    }
  };

  return (
    <Button size="sm" variant="outline" onClick={run} disabled={running}>
      {running ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : icon}Run again
    </Button>
  );
}
