"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { PageHeader } from "@/components/shared/page-header";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useProjectContext } from "@/hooks/use-project-context";
import { getProjectSetupQueryKey, setProjectSetupData, setupWriteErrorMessage, updateProjectSetup, useProjectSetup, useUserPreferences } from "@/hooks/use-project-setup";
import { NAV } from "@/lib/nav-areas";
import { useSession } from "@/utils/auth-client";
import { SetupChecklist } from "./setup-checklist";
import { Welcome } from "./welcome";
import { SetupWizard } from "./wizard";

const PROJECT_RETRIES = 15;
const PROJECT_RETRY_MS = 2000;
const CREATOR_ROLES = ["org_owner", "org_admin"];

export function SetupSkeleton() {
  return (
    <div className="space-y-6" data-testid="setup-skeleton" aria-busy="true">
      <Skeleton className="h-10 w-64" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

function ErrorState({ message, onRetry, title = "Could not load project setup", backHref, backLabel = "Back to dashboard" }: { message: string; onRetry?: () => void; title?: string; backHref?: string; backLabel?: string }) {
  return (
    <Alert variant="error" data-testid="setup-error">
      <p className="text-sm font-semibold">{title}</p>
      <p className="text-sm">{message}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {onRetry ? (
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            Retry
          </Button>
        ) : null}
        {backHref ? (
          <Link href={backHref} className="text-sm font-medium underline underline-offset-4">
            {backLabel}
          </Link>
        ) : null}
      </div>
    </Alert>
  );
}

export function SetupPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const projectParam = useSearchParams().get("project");
  const { currentProject, switchProject, refreshProjects, loading: projectLoading, error: projectError } = useProjectContext();
  const session = useSession();
  const [switchFailed, setSwitchFailed] = useState(false);
  // Bumped by Retry so the switch effect runs again.
  const [switchAttempt, setSwitchAttempt] = useState(0);
  const [wizardOpen, setWizardOpen] = useState<boolean | null>(null);
  const [welcomed, setWelcomed] = useState(false);

  // The create runner and every route act on the active project, so switch before loading.
  const needsSwitch = Boolean(projectParam && currentProject && currentProject.id !== projectParam);
  // A successful switch reloads the page, but sets the new project first: without this the old page
  // could mount the wizard and take the setup lock, so the reloaded page found it "open in another tab".
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    if (!needsSwitch || !projectParam) return;
    setSwitching(true);
    const failed = () => {
      setSwitching(false);
      setSwitchFailed(true);
    };
    void switchProject(projectParam, `/setup?project=${encodeURIComponent(projectParam)}`)
      .then((ok) => !ok && failed())
      .catch(failed);
  }, [needsSwitch, projectParam, switchProject, switchAttempt]);

  // Sign-up provisions the default project asynchronously, so a fresh account can land here before it exists:
  // ask again a few times instead of showing the skeleton for good.
  // Not gated on projectLoading: each refresh toggles it, which would restart the effect and reset the count.
  const noProject = !projectParam && !currentProject;
  const [gaveUp, setGaveUp] = useState(false);
  // Read inside the interval without restarting it: a tick during a load waits, so an older empty answer cannot race a newer one.
  const loadingNow = useRef(projectLoading);
  useEffect(() => {
    loadingNow.current = projectLoading;
  }, [projectLoading]);
  useEffect(() => {
    if (!noProject || gaveUp) return;
    let tries = 0;
    const timer = setInterval(() => {
      if (loadingNow.current) return;
      if (++tries > PROJECT_RETRIES) {
        clearInterval(timer);
        setGaveUp(true);
        return;
      }
      void refreshProjects();
    }, PROJECT_RETRY_MS);
    return () => clearInterval(timer);
  }, [noProject, gaveUp, refreshProjects]);

  const projectId = needsSwitch || switching ? null : (projectParam ?? currentProject?.id ?? null);
  const setup = useProjectSetup(projectId);
  const prefs = useUserPreferences();

  const isCreator = CREATOR_ROLES.includes(currentProject?.userRole ?? "");
  // Wait for the project: a fresh creator's role is unknown until it loads, and guessing "member" would
  // send them to the member welcome (no Start setup) for good.
  const unseenMember = prefs.data && !prefs.data.seen && Boolean(currentProject) && !isCreator;
  useEffect(() => {
    if (unseenMember) router.replace("/setup/welcome");
  }, [unseenMember, router]);

  if (noProject && gaveUp) {
    return (
      <ErrorState
        title={projectError ? "Could not load your projects" : "No project to set up"}
        message={projectError ? "Check your connection and try again." : "Pick or create a project in the project switcher, then open Project setup again."}
        backHref="/"
        onRetry={() => {
          setGaveUp(false);
          void refreshProjects();
        }}
      />
    );
  }
  if (switchFailed) {
    return (
      <ErrorState
        title="Could not open the project"
        message="The project could not be opened."
        backHref="/"
        onRetry={() => {
          setSwitchFailed(false);
          setSwitchAttempt((n) => n + 1);
        }}
      />
    );
  }
  if (projectLoading || !projectId || setup.isPending || prefs.isPending || unseenMember) {
    if (setup.isError || prefs.isError) {
      return <ErrorState message="Check your connection and try again." onRetry={() => { void setup.refetch(); void prefs.refetch(); }} />;
    }
    return <SetupSkeleton />;
  }
  if (setup.isError || prefs.isError || !setup.data || !prefs.data) {
    const status = (setup.error as { status?: number } | null)?.status;
    // No access is not a connection problem: say so, and do not suggest a retry that cannot help.
    if (status === 401) {
      return <ErrorState title="Your session has ended" message="Sign in again to continue setup." backHref="/sign-in" backLabel="Sign in" />;
    }
    if (status === 403 || status === 404) {
      return <ErrorState title="You can't open setup for this project" message="Ask a project admin for access, or pick another project." backHref="/" />;
    }
    return <ErrorState message="Check your connection and try again." onRetry={() => { void setup.refetch(); void prefs.refetch(); }} />;
  }

  const { state, checklist, permissions, projectName } = setup.data;

  if (isCreator && !prefs.data.seen && !welcomed) {
    return <Welcome mode="creator" projectName={projectName} organizationName={currentProject?.organizationName} onDone={() => { setWelcomed(true); if (permissions.canEdit) setWizardOpen(true); }} />;
  }

  const finished = state.status === "completed" || state.status === "dismissed";
  // Not started on a project that already has data: offer Start setup instead of opening (and starting) it, the same rule as the sidebar and card.
  const autoOpen = permissions.canEdit && !finished && (state.status === "in_progress" || (isCreator && setup.data.projectEmpty));
  // Latch the auto-open: finishing flips `finished`, which must not unmount the wizard and its one-time ping URLs.
  if (wizardOpen === null && autoOpen) setWizardOpen(true);
  const open = wizardOpen ?? autoOpen;

  if (open && permissions.canEdit) {
    return <SetupWizard response={setup.data} persona={prefs.data.persona} userEmail={session.data?.user?.email} />;
  }

  const write = async (status: "in_progress" | "dismissed") => {
    try {
      const res = await updateProjectSetup(projectId, { expectedUpdatedAt: state.updatedAt, status });
      setProjectSetupData(queryClient, projectId, res);
      return true;
    } catch (error) {
      void queryClient.invalidateQueries({ queryKey: getProjectSetupQueryKey(projectId) });
      toast.error(setupWriteErrorMessage(error, "Could not update setup. Try again."));
      return false;
    }
  };

  const actions = permissions.canEdit ? (
    finished ? (
      <Button onClick={async () => (await write("in_progress")) && setWizardOpen(true)}>Run setup again</Button>
    ) : (
      <>
        <Button onClick={() => setWizardOpen(true)}>{state.status === "in_progress" ? "Continue" : "Start setup"}</Button>
        <Button variant="ghost" onClick={() => void write("dismissed")}>
          Dismiss
        </Button>
      </>
    )
  ) : null;

  return (
    <div className="space-y-6" data-testid="setup-checklist-view">
      <PageHeader
        title="Project setup"
        description={`${checklist.done} of ${checklist.total} done in ${projectName}`}
        icon={NAV.projectSetup.icon}
        tone={NAV.projectSetup.tone}
        actions={actions}
      />
      {!permissions.canEdit ? <Alert variant="info">You have view access. A project admin can finish setup.</Alert> : null}
      {state.status === "dismissed" ? (
        <Alert variant="info">Getting started was dismissed. The dashboard shows its usual content; Project setup stays in Cmd+K and Organization &gt; Projects.</Alert>
      ) : null}
      <SetupChecklist checklist={checklist} />
    </div>
  );
}
