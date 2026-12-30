"use client";

import { channelsOptional } from "@/lib/incident-settings";
import React, { useState, useEffect, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { CreateJob } from "./create-job";
import { AlertSettings } from "@/components/alerts/alert-settings";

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
import { useAppConfig } from "@/hooks/use-app-config";
import { useHydrated } from "@/hooks/use-hydrated";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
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
}

interface JobAlertConfig {
  enabled: boolean;
  notificationProviders: string[];
  alertOnFailure: boolean;
  alertOnSuccess: boolean;
  alertOnTimeout: boolean;
  failureThreshold: number;
  recoveryThreshold: number;
  customMessage?: string;
  incidentEnabled?: boolean;
  incidentSeverity?: "sev1" | "sev2" | "sev3" | "sev4";
  autoResolveIncident?: boolean;
  runbookUrl?: string;
}

/** The draft is in sessionStorage, which the server does not have, so the steps render only after hydration (#418). */
export function JobCreationWizard() {
  const hydrated = useHydrated();
  if (hydrated) return <JobCreationSteps />;
  return (
    <div className="flex min-h-[400px] items-center justify-center">
      <SupercheckLoading size="md" message="Loading job wizard..." />
    </div>
  );
}

function JobCreationSteps() {
  const openedProjectId = useOpenedProjectId();
  // Drafts are per project, so a draft from another project never seeds this one.
  const draftKey = useCallback((name: string) => `${name}:${openedProjectId}`, [openedProjectId]);
  const router = useRouter();
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const stepFromUrl = searchParams.get('step') as "job" | "alerts" | null;
  const { maxJobNotificationChannels } = useAppConfig();

  // Default cron schedule: weekly on Sunday at midnight UTC
  const DEFAULT_CRON_SCHEDULE = "";

  // Restore form data from sessionStorage if available (survives page refresh)
  const getInitialFormData = () => {
    if (typeof window !== 'undefined') {
      const saved = sessionStorage.getItem(draftKey('playwright-job-draft'));
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch {
          return { name: "", description: "", cronSchedule: DEFAULT_CRON_SCHEDULE, tests: [] as Test[] };
        }
      }
    }
    return { name: "", description: "", cronSchedule: DEFAULT_CRON_SCHEDULE, tests: [] as Test[] };
  };

  const getInitialAlertConfig = () => {
    if (typeof window !== 'undefined') {
      const saved = sessionStorage.getItem(draftKey('playwright-job-alert-draft'));
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch {
          return {
            enabled: false,
            notificationProviders: [],
            alertOnFailure: true,
            alertOnSuccess: true,
            alertOnTimeout: true,
            failureThreshold: 1,
            recoveryThreshold: 1,
          };
        }
      }
    }
    return {
      enabled: false,
      notificationProviders: [],
      alertOnFailure: true,
      alertOnSuccess: true,
      alertOnTimeout: true,
      failureThreshold: 1,
      recoveryThreshold: 1,
    };
  };

  const [currentStep, setCurrentStep] = useState<"job" | "alerts">(stepFromUrl || "job");
  const [formData, setFormData] = useState<FormData>(getInitialFormData());
  const [alertConfig, setAlertConfig] = useState<JobAlertConfig>(getInitialAlertConfig());

  const [isSubmitting, setIsSubmitting] = useState(false);

  // Persist form data to sessionStorage whenever it changes
  useEffect(() => {
    if (typeof window !== 'undefined') {
      sessionStorage.setItem(draftKey('playwright-job-draft'), JSON.stringify(formData));
    }
  }, [formData, draftKey]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      sessionStorage.setItem(draftKey('playwright-job-alert-draft'), JSON.stringify(alertConfig));
    }
  }, [alertConfig, draftKey]);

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

  const handleJobNext = (data: Record<string, unknown>) => {
    // Validate that at least one test is selected
    if (formData.tests.length === 0) {
      toast.error("Validation Error", {
        description: "Please select at least one test for the job"
      });
      return;
    }

    // The form hands over only the test ids. Keep the tests themselves, which Back shows again.
    setFormData((prev) => ({
      name: (data.name as string) || "",
      description: (data.description as string) || "",
      cronSchedule: (data.cronSchedule as string) || "",
      tests: prev.tests,
    }));
    setCurrentStep("alerts");
  };

  const handleAlertsNext = () => {
    // Validate alert configuration before proceeding
    if (alertConfig.enabled) {
      if (
        !alertConfig.notificationProviders?.length && !channelsOptional(alertConfig, "job")
      ) {
        toast.error("Validation Error", {
          description:
            "Select a notification channel or enable incidents for failures or timeouts",
        });
        return;
      }

      // Check notification channel limit
      if (alertConfig.notificationProviders.length > maxJobNotificationChannels) {
        toast.error("Validation Error", {
          description: `You can only select up to ${maxJobNotificationChannels} notification channels`,
        });
        return;
      }

      // Check if at least one alert type is selected
      const alertTypesSelected = [
        alertConfig.alertOnFailure,
        alertConfig.alertOnSuccess,
        alertConfig.alertOnTimeout,
      ].some(Boolean);

      if (!alertTypesSelected) {
        toast.error("Validation Error", {
          description:
            "At least one alert type must be selected when alerts are enabled",
        });
        return;
      }
    }

    handleCreateJob();
  };

  const handleAlertsBack = () => {
    setCurrentStep("job");
  };

  const handleCreateJob = async () => {
    try {
      setIsSubmitting(true);
      const finalData = {
        ...formData,
        tests: formData.tests.map(({ id }) => ({ id })),
        alertConfig: alertConfig,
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
      setIsSubmitting(false);
    }
  };

  // Step 1: Job Details
  if (currentStep === "job") {
    return (
      <CreateJob
        onSave={handleJobNext}
        onCancel={() => router.push("/jobs/create")}
        hideAlerts={true}
        initialValues={formData}
        selectedTests={formData.tests}
        setSelectedTests={(tests) =>
          setFormData((prev) => ({
            ...prev,
            tests: Array.isArray(tests) ? tests : [],
          }))
        }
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
            <AlertSettings
              value={alertConfig}
              onChange={(config) =>
                setAlertConfig({
                  enabled: config.enabled,
                  notificationProviders: config.notificationProviders,
                  alertOnFailure: config.alertOnFailure,
                  alertOnSuccess: config.alertOnSuccess || false,
                  alertOnTimeout: config.alertOnTimeout || false,
                  failureThreshold: config.failureThreshold,
                  recoveryThreshold: config.recoveryThreshold,
                  customMessage: config.customMessage,
                  incidentEnabled: config.incidentEnabled,
                  incidentSeverity: config.incidentSeverity,
                  autoResolveIncident: config.autoResolveIncident,
                  runbookUrl: config.runbookUrl,
                })
              }
              context="job"
            />

            <div className="flex justify-end gap-4 pt-4">
              <Button variant="outline" onClick={handleAlertsBack} disabled={isSubmitting}>
                Back
              </Button>
              <Button onClick={handleAlertsNext} disabled={isSubmitting}>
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
