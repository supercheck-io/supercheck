"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccessPaused } from "@/components/subscription-guard";
import { useAppConfig } from "@/hooks/use-app-config";
import { useProjectContext } from "@/hooks/use-project-context";
import { savePreferences, updateProjectSetup, USER_PREFERENCES_QUERY_KEY, useProjectSetup, useUserPreferences } from "@/hooks/use-project-setup";
import type { SetupResponse } from "@/lib/setup/types";
import { cn } from "@/lib/utils";
import { useSession } from "@/utils/auth-client";
import { AddressForm } from "./address-form";
import { FailedCheck, RunningCheck, Watching } from "./check-result";
import { acceptStatus, changeAddress, outcomeOf, siteHost, startWatching, FieldError, type WatchedSite } from "./first-monitor";
import { useFirstCheck } from "./use-first-check";
import { useSetupLock } from "./use-setup-lock";
import { useSignupOnce } from "./use-signup-once";

const PROJECT_RETRIES = 15;
const PROJECT_RETRY_MS = 2000;
const CREATOR_ROLES = ["org_owner", "org_admin"];

export function FirstRunSkeleton() {
  return (
    <div className="mx-auto w-full max-w-lg space-y-6" data-testid="setup-skeleton" aria-busy="true">
      <Skeleton className="h-10 w-64" />
      <Skeleton className="h-48 w-full" />
    </div>
  );
}

function ErrorState({ message, onRetry, title = "Could not load setup", backHref, backLabel = "Go to the Command Center" }: { message: string; onRetry?: () => void; title?: string; backHref?: string; backLabel?: string }) {
  return (
    <Alert variant="error" className="mx-auto max-w-lg" data-testid="setup-error">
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

/** The form is for an empty project whose setup is not finished. Everything else goes to the dashboard. */
export const canStartHere = (setup: SetupResponse) =>
  setup.permissions.canEdit && setup.projectEmpty && (setup.state.status === "not_started" || setup.state.status === "in_progress");

/** /setup: picks the project, then shows the form or goes to the dashboard. */
export function FirstRunPage() {
  const router = useRouter();
  const projectParam = useSearchParams().get("project");
  const { currentProject, switchProject, refreshProjects, loading: projectLoading, error: projectError } = useProjectContext();
  const [switchFailed, setSwitchFailed] = useState(false);
  // Bumped by Retry so the switch effect runs again.
  const [switchAttempt, setSwitchAttempt] = useState(0);

  // Every route here acts on the active project, so switch before loading.
  const needsSwitch = Boolean(projectParam && currentProject && currentProject.id !== projectParam);
  // A successful switch reloads the page, but sets the new project first: without this the old page
  // could take the setup lock, so the reloaded page found it "open in another tab".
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
  const noProject = !currentProject;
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
  // Wait for the project: a fresh creator's role is unknown until it loads.
  const unseenMember = Boolean(prefs.data && !prefs.data.seen && currentProject && !isCreator);
  // Latched: finishing setup must not take the result off the screen.
  const [started, setStarted] = useState(false);
  const ready = Boolean(projectId && currentProject && !projectLoading && setup.data && prefs.data && !setup.isError && !prefs.isError);
  const showForm = started || (ready && !unseenMember && canStartHere(setup.data!));
  if (showForm && !started) setStarted(true);
  const leave = ready && !showForm;
  useEffect(() => {
    if (leave) router.replace(unseenMember ? "/setup/welcome" : "/");
  }, [leave, unseenMember, router]);

  if (showForm && setup.data && prefs.data && projectId) {
    return <FirstRun setup={setup.data} projectId={projectId} seen={prefs.data.seen} isCreator={isCreator} />;
  }
  if (noProject && gaveUp) {
    return (
      <ErrorState
        title={projectError ? "Could not load your projects" : "No project to set up"}
        message={projectError ? "Check your connection and try again." : "Pick or create a project on the dashboard first."}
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
  if (setup.isError || prefs.isError) {
    const status = (setup.error as { status?: number } | null)?.status;
    // No access is not a connection problem: say so, and do not suggest a retry that cannot help.
    if (status === 401) return <ErrorState title="Your session has ended" message="Sign in again to continue." backHref="/sign-in" backLabel="Sign in" />;
    if (status === 403 || status === 404) return <ErrorState title="You can't set up this project" message="Ask a project admin for access, or pick another project." backHref="/" />;
    return (
      <ErrorState
        message="Check your connection and try again."
        backHref="/"
        onRetry={() => {
          void setup.refetch();
          void prefs.refetch();
        }}
      />
    );
  }
  return <FirstRunSkeleton />;
}

/** The form, the running check, its result and the picture, in one place. */
function FirstRun({ setup, projectId, seen, isCreator }: { setup: SetupResponse; projectId: string; seen: boolean; isCreator: boolean }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const session = useSession();
  const { isSelfHosted, isFetched, error: configError } = useAppConfig();
  // Kept from the first render: saving the form marks the person as seen.
  const [isNew] = useState(!seen);
  // UK and EU rules: a choice about these emails at sign-up. Only a new Cloud account starts a trial and gets them.
  const asksSetupEmails = isNew && isCreator && isFetched && !configError && !isSelfHosted;
  useSignupOnce("creator", isNew && isCreator);

  // The Free plan can watch a website. Without access the server refuses the monitor only after the alert email is saved; the notice above says why.
  const paused = useAccessPaused() === "billing";
  const lockToken = useMemo(() => crypto.randomUUID(), []);
  const [site, setSite] = useState<WatchedSite | null>(null);
  const tried = useRef(false);
  const lock = useSetupLock(projectId, site === null, setup.state.lock, lockToken);
  const check = useFirstCheck(projectId);
  const [changing, setChanging] = useState(false);
  const [continued, setContinued] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const everyMinutes = Math.max(5, setup.minIntervalMinutes);

  const goToDashboard = () => {
    // Lists read before the first monitor existed are out of date now.
    void queryClient.invalidateQueries();
    router.push("/");
  };

  const saveChoice = async (setupEmails: boolean) => {
    if (!isNew) return;
    try {
      const saved = await savePreferences({ persona: null, ...(asksSetupEmails ? { setupEmails } : {}) });
      queryClient.setQueryData(USER_PREFERENCES_QUERY_KEY, saved);
    } catch (cause) {
      // An admin who is impersonating cannot answer for the person; the rest of setup goes on.
      if ((cause as { status?: number; message?: string }).status === 403 && (cause as Error).message === "impersonated") return;
      throw new FieldError("Could not save your choice about setup emails. Try again.");
    }
  };

  const skip = async (setupEmails: boolean) => {
    // Leaving must always work: a lost write only means the form opens again.
    await saveChoice(setupEmails).catch(() => undefined);
    // Stays open, so links in setup emails still lead to the form.
    // The skipped website keeps the next steps once the project has something in it.
    await updateProjectSetup(projectId, { expectedUpdatedAt: setup.state.updatedAt, lockToken, status: "in_progress", skipped: ["app"] }).catch(() => undefined);
    goToDashboard();
  };

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof FieldError ? cause.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const outcome = check.result && !check.running ? outcomeOf(check.result) : null;
  const wide = Boolean(continued || outcome?.kind === "up");

  let screen;
  if (!site) {
    screen = (
      <>
        <LockNotice lock={lock} canTakeOver={setup.permissions.canUpdateProject} />
        <AddressForm
          initialUrl={setup.state.draft.app?.url}
          initialEmail={session.data?.user?.email}
          everyMinutes={everyMinutes}
          asksSetupEmails={asksSetupEmails}
          disabled={paused || lock.readOnly || lock.reclaimWaitSeconds > 0}
          onSkip={skip}
          onSubmit={async (values) => {
            const made = await startWatching({ projectId, ...values, lockToken, userId: session.data?.user?.id, tried, holdLock: lock.heartbeat, saveChoice: () => saveChoice(values.setupEmails) });
            if (!made) return goToDashboard();
            setSite(made);
            void act(() => check.follow(made));
          }}
        />
      </>
    );
  } else if (changing) {
    screen = (
      <AddressForm
        mode="change"
        initialUrl={site.url}
        everyMinutes={everyMinutes}
        onSkip={() => setChanging(false)}
        onSubmit={async ({ url }) => {
          // The same address again changes nothing on the server, so only then a check is asked for.
          const same = url === site.url;
          // Without a check to ask for, the last answer stays.
          if (same && !setup.canCheckNow) return setChanging(false);
          const next = same ? { start: true } : { since: await changeAddress(projectId, site, url) };
          const changed = { ...site, url };
          setSite(changed);
          setChanging(false);
          void act(() => check.follow(changed, next));
        }}
      />
    );
  } else if (continued || outcome?.kind === "up") {
    screen = <Watching host={siteHost(site.url)} up={outcome?.kind === "up" ? outcome : null} everyMinutes={everyMinutes} onDone={goToDashboard} />;
  } else if (outcome) {
    screen = (
      <FailedCheck
        host={siteHost(site.url)}
        outcome={outcome}
        everyMinutes={everyMinutes}
        busy={busy}
        error={error}
        onCheckAgain={setup.canCheckNow ? () => void act(() => check.follow(site, { start: true })) : undefined}
        onContinue={() => setContinued(true)}
        onChangeAddress={() => setChanging(true)}
        onAccept={(code) =>
          void act(async () => {
            await check.follow(site, { since: await acceptStatus(projectId, site, code) });
          })
        }
      />
    );
  } else {
    screen = <RunningCheck host={siteHost(site.url)} result={check.result} slow={check.slow} waitSeconds={check.waitSeconds} onContinue={() => setContinued(true)} />;
  }
  return <div className={cn("mx-auto w-full", wide ? "max-w-4xl" : "max-w-lg")}>{screen}</div>;
}

/** Shown while someone else, or another tab, is setting this project up. */
function LockNotice({ lock, canTakeOver }: { lock: ReturnType<typeof useSetupLock>; canTakeOver: boolean }) {
  if (lock.denied) {
    return (
      <Alert variant="warning" className="mb-6">
        <p className="text-sm">You can no longer set up this project. Ask a project admin for access.</p>
      </Alert>
    );
  }
  if (!lock.holder) {
    return lock.reclaimWaitSeconds > 0 ? (
      <Alert variant="info" className="mb-6" role="status">
        <p className="text-sm">You can start in {lock.reclaimWaitSeconds} seconds, once the other page has stopped.</p>
      </Alert>
    ) : null;
  }
  const mine = lock.holder.sameUser;
  return (
    <Alert variant="warning" className="mb-6" data-testid="setup-lock">
      <p className="text-sm">{mine ? "Setup is open in another tab." : `${lock.holder.userName ?? "Someone else"} is setting up this project now.`}</p>
      {mine || canTakeOver ? (
        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void (mine ? lock.useHere() : lock.takeOver())}>
          {mine ? "Use this tab instead" : "Take over"}
        </Button>
      ) : null}
    </Alert>
  );
}
