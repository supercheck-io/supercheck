"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { CreateJob } from "./create-job";
import { useNewJobAlerts } from "./use-new-job-alerts";
import { jobForTest, useOfferedTest, type OfferedTest } from "./use-offered-test";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Loader2, SaveIcon } from "lucide-react";

import { toast } from "sonner";
import { Test } from "./schema";
import { useJobPermissions } from "@/hooks/use-rbac-permissions";
import { useHydrated } from "@/hooks/use-hydrated";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { useDraftScope } from "@/hooks/use-draft-scope";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import { PROJECT_HEADER } from "@/lib/project-header";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateJobCaches } from "@/hooks/use-jobs";
import { track } from "@/lib/analytics/track";

interface FormData {
  name: string;
  description: string;
  cronSchedule: string;
  tests: Test[];
  /** The id in `?test=` that this draft started from. */
  fromTest?: string;
}

/** The draft is in sessionStorage, which the server does not have, so the steps render only after hydration (#418). */
export function JobCreationWizard() {
  const hydrated = useHydrated();
  const projectId = useOpenedProjectId();
  const offered = useOfferedTest(false, projectId);
  if (hydrated && !offered.loading) return <JobCreationSteps key={`${projectId}:${offered.id}`} offered={offered} />;
  return (
    <div className="flex min-h-[400px] items-center justify-center">
      <SupercheckLoading size="md" message="Loading job wizard..." />
    </div>
  );
}

function JobCreationSteps({ offered }: { offered: OfferedTest }) {
  const openedProjectId = useOpenedProjectId();
  const draftScope = useDraftScope();
  // Drafts are per project and person, so one never seeds another.
  const draftKey = useCallback((name: string) => `${name}:${draftScope}`, [draftScope]);
  const router = useRouter();
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const stepFromUrl = searchParams.get('step') as "job" | "alerts" | null;
  const { canCreateJob } = useJobPermissions();

  // The draft survives a page refresh. An offered test starts a new job, unless the draft is the one it started.
  const [initial] = useState(() => {
    const read = (name: string) => {
      try {
        return JSON.parse(sessionStorage.getItem(draftKey(name)) ?? "null");
      } catch {
        return null;
      }
    };
    const draft = read('playwright-job-draft') as FormData | null;
    // A blank one was left by a failed load: it must not hide the test once that loads.
    const leftBlank = offered.test && !draft?.name && !draft?.cronSchedule;
    const restored = (draft?.fromTest ?? null) === offered.id && !leftBlank;
    const empty: FormData = { name: "", description: "", cronSchedule: "", tests: [], fromTest: offered.id ?? undefined };
    const fresh = offered.test ? { ...empty, ...jobForTest(offered.test), tests: [offered.test] } : empty;
    const form = (restored && draft) || fresh;
    // The draft still holds the offered test after it was deleted.
    const tests = offered.missing ? form.tests.filter(({ id }) => id !== offered.id) : form.tests;
    return { restored, form: { ...form, tests }, notice: !tests.length || tests.length < form.tests.length ? offered.problem : null };
  });
  const [currentStep, setCurrentStep] = useState<"job" | "alerts">((initial.restored && stepFromUrl) || "job");
  const [notice, setNotice] = useState(initial.notice);
  const [formData, setFormData] = useState<FormData>(initial.form);
  const alerts = useNewJobAlerts(draftKey('playwright-job-alert-draft'), initial.restored);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const isCreatingRef = useRef(false);

  // Persist form data to sessionStorage whenever it changes
  useEffect(() => {
    if (typeof window !== 'undefined') {
      sessionStorage.setItem(draftKey('playwright-job-draft'), JSON.stringify(formData));
    }
  }, [formData, draftKey]);

  // Clear sessionStorage on successful submission or navigation away
  const clearDraft = useCallback(() => {
    if (typeof window !== 'undefined') {
      sessionStorage.removeItem(draftKey('playwright-job-draft'));
      sessionStorage.removeItem(draftKey('playwright-job-alert-draft'));
    }
  }, [draftKey]);

  // Clear draft when navigating away from the job creation flow
  // This uses beforeunload for full page navigations and a cleanup effect
  // for client-side navigations away from /jobs/create
  useEffect(() => {
    // Track if we're staying within the wizard flow
    const isWithinWizard = (url: string) => {
      return url.includes('/jobs/create/playwright') || url.includes('step=alerts');
    };

    // Handle browser back/forward or full page navigation
    const handleBeforeUnload = () => {
      // Don't clear on page refresh or wizard navigation
      // sessionStorage survives refresh, which is intentional
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    
    // Cleanup function runs when component unmounts
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      // Check if we're navigating away from the wizard
      // Use setTimeout to let the navigation complete first
      setTimeout(() => {
        const currentPath = window.location.pathname + window.location.search;
        if (!isWithinWizard(currentPath)) {
          clearDraft();
        }
      }, 0);
    };
  }, [clearDraft]);

  // Sync URL with current step
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (currentStep === "job") {
      params.delete('step');
    } else {
      params.set('step', currentStep);
    }
    const newUrl = params.toString() ? `?${params.toString()}` : window.location.pathname;
    router.replace(newUrl, { scroll: false });
  }, [currentStep, router]);

  const tests = formData.tests;

  /** Keeps what the form holds. It hands over no tests: those are kept here, and Back shows them again. */
  const keepDetails = (data: Record<string, unknown>) => {
    const details = {
      name: ((data.name as string) || "").trim(),
      description: ((data.description as string) || "").trim(),
      cronSchedule: (data.cronSchedule as string) || "",
    };
    setFormData((prev) => ({ ...prev, ...details, tests }));
    return details;
  };

  const handleJobNext = (data: Record<string, unknown>) => {
    if (tests.length === 0) {
      toast.error("Validation Error", { description: "Please select at least one test for the job" });
      return;
    }
    keepDetails(data);
    setCurrentStep("alerts");
  };

  const handleChangeAlerts = (data: Record<string, unknown>) => {
    keepDetails(data);
    setCurrentStep("alerts");
  };

  const handleAlertsBack = () => {
    setCurrentStep("job");
  };

  const handleCreateJob = async (details: Pick<FormData, "name" | "description" | "cronSchedule">) => {
    if (isCreatingRef.current) return;
    if (!details.name || tests.length === 0) {
      // The alert step also opens from an unfinished form.
      toast.error("Fill in the job details first", { description: "A job needs a title and a test." });
      setCurrentStep("job");
      return;
    }
    const invalid = alerts.invalid();
    if (invalid) {
      toast.error("Validation Error", { description: invalid });
      return;
    }

    isCreatingRef.current = true;
    try {
      setIsSubmitting(true);
      const finalData = {
        name: details.name,
        description: details.description,
        cronSchedule: details.cronSchedule,
        tests: tests.map(({ id }) => ({ id })),
        alertConfig: await alerts.resolve(),
        jobType: "playwright" as const,
      };

      // Create job via API
      const response = await fetch("/api/jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : {}),
        },
        body: JSON.stringify(finalData),
      });

      const result = await response.json();

      if (response.ok && result.success) {
        toast.success("Success", {
          description: `Job "${finalData.name}" has been created.`,
          duration: 3000,
        });
        track("check_created", { kind: "job" });
        if (result.job?.warning) {
          toast.warning("Job created without a schedule", {
            description: result.job.warning,
          });
        }
        // Clear draft data from sessionStorage
        clearDraft();

        // Invalidate Jobs cache to ensure fresh data on jobs page
        invalidateJobCaches(queryClient);

        // Use router.push for proper navigation
        router.push("/jobs");
      } else {
        const errorMessage =
          result.error || result.message || "Failed to create job";
        console.error("Failed to create job:", errorMessage);
        toast.error("Failed to create job", {
          description: errorMessage,
        });
      }
    } catch (error) {
      console.error("Failed to create job:", error);
      toast.error("Error", {
        description:
          error instanceof Error
            ? error.message
            : "An unexpected error occurred",
      });
    } finally {
      isCreatingRef.current = false;
      setIsSubmitting(false);
    }
  };

  // Step 1: Job Details
  if (currentStep === "job") {
    return (
      <CreateJob
        onSave={handleJobNext}
        onCreate={(data) => void handleCreateJob(keepDetails(data))}
        onChangeAlerts={handleChangeAlerts}
        onKeep={(typed) => sessionStorage.setItem(draftKey('playwright-job-draft'), JSON.stringify({ ...formData, ...typed }))}
        whenItFails={alerts.line}
        creating={isSubmitting}
        createDisabled={!canCreateJob || alerts.unknown}
        notice={notice}
        onCancel={() => router.push("/jobs/create")}
        hideAlerts={true}
        initialValues={formData}
        selectedTests={formData.tests}
        setSelectedTests={(tests) => {
          setNotice(null);
          setFormData((prev) => ({
            ...prev,
            tests: Array.isArray(tests) ? tests : [],
          }));
        }}
      />
    );
  }

  // Step 2: Alert Settings
  if (currentStep === "alerts") {
    return (
      <div className="flex flex-1 flex-col p-4">
        <Card className="flex-1">
          <CardHeader>
            <h1 className="text-2xl font-semibold leading-none tracking-tight">
              Alert settings{" "}
              <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                Optional
              </span>
            </h1>
            <CardDescription>
              Configure notifications for job execution events
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {alerts.settings}

            <div className="flex justify-end gap-4 pt-4">
              <Button variant="outline" onClick={handleAlertsBack} disabled={isSubmitting}>
                Back
              </Button>
              <Button onClick={() => void handleCreateJob(formData)} disabled={isSubmitting || !canCreateJob || alerts.unknown}>
                {isSubmitting ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <SaveIcon className="mr-2 h-4 w-4" />
                )}
                {isSubmitting ? "Creating..." : "Create job"}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // This should never be reached since we only have 2 steps now
  return null;
}
