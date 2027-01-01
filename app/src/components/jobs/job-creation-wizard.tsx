"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, SaveIcon } from "lucide-react";
import { toast } from "sonner";

import { AlertSettings } from "@/components/alerts/alert-settings";
import { WhenItFails } from "@/components/alerts/when-it-fails";
import { emailChannel } from "@/components/first-run/first-monitor";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import type { AlertConfig } from "@/db/schema";
import { useNewAlertChannels } from "@/hooks/use-new-alert-channels";
import { useAppConfig } from "@/hooks/use-app-config";
import { useHydrated } from "@/hooks/use-hydrated";
import { invalidateJobCaches } from "@/hooks/use-jobs";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import { useTest } from "@/hooks/use-tests";
import { track } from "@/lib/analytics/track";
import { everyMorning, viewerTimeZone } from "@/lib/describe-schedule";
import { channelsOptional } from "@/lib/incident-settings";
import { PROJECT_HEADER } from "@/lib/project-header";
import { isUuid } from "@/lib/uuid";
import { CreateJob } from "./create-job";
import type { Test } from "./schema";

type JobType = "playwright" | "k6";
type Step = "job" | "alerts";

interface JobDraft {
  name: string;
  description: string;
  cronSchedule: string;
  tests: Test[];
}

const EMPTY: JobDraft = { name: "", description: "", cronSchedule: "", tests: [] };
/** The longest title the form accepts. */
const MAX_NAME = 255;

const Loading = () => (
  <div className="flex min-h-[400px] items-center justify-center">
    <SupercheckLoading size="md" message="Loading job wizard..." />
  </div>
);

/** The draft is in sessionStorage, which the server does not have, so the steps render only after hydration (#418). */
export function JobCreationWizard({ jobType = "playwright" }: { jobType?: JobType }) {
  const hydrated = useHydrated();
  const searchParams = useSearchParams();
  // Kept from the first render: the steps take it out of the address once the form is filled in.
  const [testId] = useState(() => searchParams.get("test"));
  if (!hydrated) return <Loading />;
  return testId ? <JobForTest jobType={jobType} testId={testId} /> : <JobCreationSteps jobType={jobType} />;
}

/** `?test=`: a job that runs this test every day. Any test that this project or this kind of job cannot use opens the normal form. */
function JobForTest({ jobType, testId }: { jobType: JobType; testId: string }) {
  const known = isUuid(testId);
  const { data: test, error, isLoading } = useTest(known ? testId : null, { fresh: true });
  const usable = known && !isLoading && !error && test && (test.type === "performance") === (jobType === "k6") ? test : null;
  const failed = Boolean(error && (error as { status?: number }).status !== 404);
  const message = isLoading || usable ? null : failed ? "The test could not be loaded" : test && !error && known ? "This kind of job cannot run that test" : "That test is not in this project";

  useEffect(() => {
    if (message) toast.error(message, { id: "job-for-test", description: "Select a test below." });
  }, [message]);

  if (isLoading) return <Loading />;
  if (!usable) return <JobCreationSteps jobType={jobType} />;
  const title = usable.title || usable.name;
  const ending = ", daily";
  return (
    <JobCreationSteps
      jobType={jobType}
      start={{
        name: `${title.slice(0, MAX_NAME - ending.length)}${ending}`,
        description: "",
        cronSchedule: everyMorning(viewerTimeZone()),
        tests: [{ id: usable.id, name: title, description: usable.description ?? null, type: usable.type as Test["type"], tags: usable.tags }],
      }}
    />
  );
}

function readDraft<T>(key: string): T | null {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

function JobCreationSteps({ jobType, start }: { jobType: JobType; start?: JobDraft }) {
  const openedProjectId = useOpenedProjectId();
  // Drafts are per project, so a draft from another project never seeds this one.
  const jobKey = `${jobType}-job-draft:${openedProjectId}`;
  const alertKey = `${jobType}-job-alert-draft:${openedProjectId}`;
  const router = useRouter();
  const queryClient = useQueryClient();
  const stepFromUrl = useSearchParams().get("step") as Step | null;
  const { maxJobNotificationChannels } = useAppConfig();
  const channels = useNewAlertChannels();

  const [currentStep, setCurrentStep] = useState<Step>(start ? "job" : stepFromUrl || "job");
  const [job, setJob] = useState<JobDraft>(() => start ?? { ...EMPTY, ...readDraft<JobDraft>(jobKey) });
  // Null until someone changes the alert step: until then the defaults follow the channels of the project.
  const [alertEdit, setAlertEdit] = useState<AlertConfig | null>(() => {
    const saved = start ? null : readDraft<AlertConfig & { edited?: boolean }>(alertKey);
    if (!saved) return null;
    const { edited, ...config } = saved;
    // shortcut: can go once no tab is left open from before 1.9.0, when the form stored its switched-off default without anyone choosing it.
    return edited || config.enabled ? config : null;
  });
  const [isCreating, setIsCreating] = useState(false);
  // A second press arrives before the button is disabled.
  const creatingRef = useRef(false);
  // A late render must not bring the draft of the created job back.
  const createdRef = useRef(false);

  const alertConfig: AlertConfig = alertEdit ?? {
    enabled: true,
    notificationProviders: channels.working.slice(0, maxJobNotificationChannels),
    alertOnFailure: true,
    alertOnSuccess: true,
    alertOnTimeout: true,
    failureThreshold: 1,
    recoveryThreshold: 1,
  };
  // The first channel of the project is made when the job is saved, and only when the form names it.
  const newEmail = alertConfig.enabled && (alertConfig.alertOnFailure || alertConfig.alertOnTimeout) ? channels.firstEmail : undefined;
  // Never save as "nobody is told" only because the list could not be read.
  const channelsUnknown = channels.state === "loading" || (channels.state === "failed" && alertConfig.enabled && !alertConfig.notificationProviders.length);

  useEffect(() => {
    if (!createdRef.current) sessionStorage.setItem(jobKey, JSON.stringify(job));
  }, [job, jobKey]);

  useEffect(() => {
    if (createdRef.current) return;
    if (alertEdit) sessionStorage.setItem(alertKey, JSON.stringify({ ...alertEdit, edited: true }));
    else sessionStorage.removeItem(alertKey);
  }, [alertEdit, alertKey]);

  const clearDraft = useCallback(() => {
    sessionStorage.removeItem(jobKey);
    sessionStorage.removeItem(alertKey);
  }, [jobKey, alertKey]);

  // A draft survives a page refresh, but not leaving the wizard.
  useEffect(
    () => () => {
      // Let the navigation complete first.
      setTimeout(() => {
        if (!`${window.location.pathname}${window.location.search}`.includes(`/jobs/create/${jobType}`)) clearDraft();
      }, 0);
    },
    [clearDraft, jobType],
  );

  // Keep the step in the address. The test is in the form by now, so a refresh restores the draft instead of starting over.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    params.delete("test");
    if (currentStep === "job") params.delete("step");
    else params.set("step", currentStep);
    router.replace(params.toString() ? `?${params}` : window.location.pathname, { scroll: false });
  }, [currentStep, router]);

  /** What the form holds. It hands over only the test ids, so the tests themselves stay, which Back shows again. */
  const withForm = (data: { name?: unknown; description?: unknown; cronSchedule?: unknown }): JobDraft => ({
    name: String(data.name ?? ""),
    description: String(data.description ?? ""),
    cronSchedule: String(data.cronSchedule ?? ""),
    tests: job.tests,
  });
  const openAlerts = (data: Parameters<typeof withForm>[0]) => {
    setJob(withForm(data));
    setCurrentStep("alerts");
  };

  /** Why these alert settings cannot be saved. */
  const alertProblem = () => {
    if (!alertConfig.enabled) return null;
    if (!alertConfig.notificationProviders.length && !newEmail && !channelsOptional(alertConfig, "job")) {
      return "Select a notification channel or enable incidents for failures or timeouts";
    }
    if (alertConfig.notificationProviders.length > maxJobNotificationChannels) {
      return `You can only select up to ${maxJobNotificationChannels} notification channels`;
    }
    if (!alertConfig.alertOnFailure && !alertConfig.alertOnSuccess && !alertConfig.alertOnTimeout) {
      return "At least one alert type must be selected when alerts are enabled";
    }
    return null;
  };

  const createJob = async (draft: JobDraft) => {
    if (creatingRef.current) return;
    // "Change" opens the alerts before the form is finished.
    if (!draft.name.trim() || !draft.tests.length) {
      toast.error("Add a title and select a test first");
      setCurrentStep("job");
      return;
    }
    const problem = alertProblem();
    if (problem) {
      toast.error("Validation Error", { description: problem });
      return;
    }

    creatingRef.current = true;
    setIsCreating(true);
    try {
      let notificationProviders = alertConfig.notificationProviders;
      if (newEmail && openedProjectId) {
        notificationProviders = [await emailChannel(openedProjectId, newEmail)];
        // A second try after a failure keeps using it.
        if (alertEdit) setAlertEdit({ ...alertEdit, notificationProviders });
        void channels.refresh();
      }
      const response = await fetch("/api/jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : {}),
        },
        body: JSON.stringify({
          ...draft,
          tests: draft.tests.map(({ id }) => ({ id })),
          alertConfig: { ...alertConfig, notificationProviders },
          jobType,
        }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || result.message || "Failed to create job");

      toast.success("Success", { description: `Job "${draft.name}" has been created.`, duration: 3000 });
      track("check_created", { kind: "job" });
      if (result.job?.warning) {
        toast.warning("Job created without a schedule", { description: result.job.warning });
      }
      createdRef.current = true;
      clearDraft();
      invalidateJobCaches(queryClient);
      router.push("/jobs");
    } catch (error) {
      console.error("Failed to create job:", error);
      toast.error("Failed to create job", { description: error instanceof Error ? error.message : "An unexpected error occurred" });
    } finally {
      creatingRef.current = false;
      setIsCreating(false);
    }
  };

  if (currentStep === "job") {
    return (
      <CreateJob
        hideAlerts
        onSave={openAlerts}
        onChangeAlerts={openAlerts}
        onCreate={(data) => {
          const draft = withForm(data);
          setJob(draft);
          void createJob(draft);
        }}
        creating={isCreating}
        createDisabled={channelsUnknown}
        whenItFails={(change) => (
          <WhenItFails context="job" config={alertConfig} channels={channels.providers} state={channels.state} newEmail={newEmail} mayNotAddChannel={!channels.mayAddChannel} canConfigureOnCall={channels.mayConfigureOnCall} action={change} />
        )}
        onCancel={() => router.push("/jobs/create")}
        initialValues={job}
        selectedTests={job.tests}
        // A k6 job runs one test.
        setSelectedTests={(tests) => setJob((prev) => ({ ...prev, tests: jobType === "k6" ? tests.slice(0, 1) : tests }))}
        performanceMode={jobType === "k6"}
      />
    );
  }

  return (
    <div className="flex flex-1 flex-col p-4">
      <Card className="flex-1">
        <CardHeader>
          <h1 className="text-2xl font-semibold leading-none tracking-tight">
            Alert settings{" "}
            <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">Optional</span>
          </h1>
          <CardDescription>
            {jobType === "k6" ? "Configure notifications for this performance job" : "Configure notifications for job execution events"}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {channels.state === "loading" ? (
            // An edit made before the channels are known would save none of them.
            <p role="status" className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Loading your channels...</p>
          ) : (
            <AlertSettings value={alertConfig} onChange={setAlertEdit} context="job" onChannelAdded={channels.refresh} />
          )}
          {channels.state === "failed" && channelsUnknown && (
            <p role="alert" className="text-sm text-destructive">Could not load your channels. Reload the page to try again.</p>
          )}
          <div className="flex justify-end gap-4 pt-4">
            <Button variant="outline" onClick={() => setCurrentStep("job")} disabled={isCreating}>
              Back
            </Button>
            <Button onClick={() => void createJob(job)} disabled={isCreating || channelsUnknown}>
              {isCreating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <SaveIcon className="mr-2 h-4 w-4" />}
              {isCreating ? "Creating..." : "Create job"}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
