"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { IconChip } from "@/components/ui/icon-chip";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useAppConfig } from "@/hooks/use-app-config";
import { useProjectContextSafe } from "@/hooks/use-project-context";
import { getProjectSetupQueryKey, setProjectSetupData, setupWriteErrorMessage, updateProjectSetup, useProjectSetup } from "@/hooks/use-project-setup";
import type { Checklist } from "@/lib/setup/checklist";
import { CHECKLIST_ICONS } from "./setup-checklist";
import type { ProjectSetupStatus } from "@/db/schema/project-setup";

interface ChecklistLauncherProps {
  checklist: Checklist;
  status: ProjectSetupStatus;
  canEdit: boolean;
  projectId: string;
  onDismiss?: () => void;
  dismissing?: boolean;
}

const MAX_ITEMS = 5;
const openKey = (projectId: string) => `supercheck:setup-launcher-open:${projectId}`;

function ProgressRing({ percent }: { percent: number }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 18 18" className="size-[18px] -rotate-90" aria-hidden="true">
      <circle cx="9" cy="9" r={r} fill="none" strokeWidth="2.5" className="stroke-primary/20" />
      <circle
        cx="9" cy="9" r={r} fill="none" strokeWidth="2.5" strokeLinecap="round"
        className="stroke-primary motion-safe:transition-[stroke-dashoffset]"
        strokeDasharray={c} strokeDashoffset={c * (1 - percent / 100)}
      />
    </svg>
  );
}

function ChecklistPanel({ checklist, canEdit, projectId, started, onDismiss, dismissing, onNavigate }: ChecklistLauncherProps & { started: boolean; onNavigate: () => void }) {
  const { done, total } = checklist;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const todo = checklist.items.filter((item) => !item.done);
  const shown = todo.slice(0, MAX_ITEMS);
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">{done} of {total} done</p>
        <Progress value={percent} aria-label={`Setup progress, ${done} of ${total} done`} />
      </div>
      {todo.length === 0 ? (
        <p className="text-sm text-muted-foreground">Every item is done.</p>
      ) : (
        <ul className="space-y-1">
          {shown.map((item) => (
            <li key={item.key}>
              <Link href={item.href} onClick={onNavigate} className="flex items-center gap-3 rounded-lg px-2 py-2 text-sm transition-colors hover:bg-accent">
                {CHECKLIST_ICONS[item.key] ? <IconChip icon={CHECKLIST_ICONS[item.key].icon} tone={CHECKLIST_ICONS[item.key].tone} size="sm" /> : null}
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {todo.length > shown.length || done > 0 ? (
        <p className="text-xs text-muted-foreground">
          {done > 0 ? `${done} done` : null}
          {done > 0 && todo.length > shown.length ? ", " : null}
          {todo.length > shown.length ? `${todo.length - shown.length} more in full setup` : null}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button asChild size="sm" variant={canEdit ? "default" : "outline"} className="flex-1" onClick={onNavigate}>
          <Link href={`/setup?project=${projectId}`}>{!canEdit ? "View checklist" : started ? "Open full setup" : "Start setup"}</Link>
        </Button>
        {canEdit && onDismiss ? (
          <Button size="sm" variant="ghost" onClick={onDismiss} disabled={dismissing}>
            Hide checklist
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** Floating pill (bottom-left of the content, clear of the toasts and support chat on the right) that opens the checklist. */
export function ChecklistLauncher(props: ChecklistLauncherProps) {
  const { checklist, status, projectId } = props;
  const { done, total } = checklist;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const started = status === "in_progress" || done > 0;
  const mobile = useMediaQuery("(max-width: 639px)");
  // Open once on the first visit to a project that has not started; after that, remember the last choice per browser.
  // The launcher mounts only after the setup query resolves in the browser, so reading storage here is safe.
  // The automatic first open skips small screens, and never takes focus from the page.
  const [initial] = useState(() => {
    try {
      const saved = localStorage.getItem(openKey(projectId));
      if (saved === null) return { open: !started && !mobile, auto: !started && !mobile };
      return { open: saved === "1", auto: false };
    } catch {
      return { open: false, auto: false }; // storage blocked: stay collapsed
    }
  });
  const [open, setOpenState] = useState(initial.open);
  const [autoOpened, setAutoOpened] = useState(initial.auto);
  const titleId = useId();

  useEffect(() => {
    try {
      if (localStorage.getItem(openKey(projectId)) === null) localStorage.setItem(openKey(projectId), initial.auto ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [projectId, initial.auto]);

  // Leave room under the dashboard so the last row can scroll clear of the pill (see ShellMain in the main layout).
  useEffect(() => {
    document.body.dataset.setupLauncher = "1";
    return () => {
      delete document.body.dataset.setupLauncher;
    };
  }, []);

  const setOpen = (next: boolean) => {
    setAutoOpened(false);
    setOpenState(next);
    try {
      localStorage.setItem(openKey(projectId), next ? "1" : "0");
    } catch {
      /* ignore */
    }
  };

  const pill = (
    <button
      type="button"
      data-testid="getting-started-launcher"
      aria-expanded={open}
      aria-label={`Getting started, ${done} of ${total} done`}
      className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-4 z-30 flex items-center gap-2 rounded-full border bg-background py-2 pr-4 pl-3 text-sm font-medium shadow-md transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:left-[calc(var(--sidebar-width)+1rem)] [body:has([data-slot=sidebar][data-state=collapsed])_&]:md:left-[calc(3rem+1rem)]"
    >
      <ProgressRing percent={percent} />
      <span>Getting started</span>
      <span className="text-muted-foreground">{done}/{total}</span>
    </button>
  );
  const panel = <ChecklistPanel {...props} started={started} onNavigate={() => setOpen(false)} />;

  if (mobile) {
    return (
      <>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger asChild>{pill}</SheetTrigger>
          <SheetContent side="bottom" aria-labelledby={titleId} className="max-h-dvh gap-3 overflow-y-auto p-4" data-testid="getting-started-panel">
            <SheetTitle id={titleId}>Getting started</SheetTitle>
            <SheetDescription className="sr-only">Your setup checklist</SheetDescription>
            {panel}
          </SheetContent>
        </Sheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{pill}</PopoverTrigger>
      <PopoverContent aria-labelledby={titleId} onOpenAutoFocus={(e) => autoOpened && e.preventDefault()} side="top" align="start" sideOffset={8} className="w-[360px] max-w-[calc(100vw-2rem)] space-y-3 p-4" data-testid="getting-started-panel">
        <h2 id={titleId} className="text-base font-semibold">Getting started</h2>
        {panel}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Dashboard slot (D15). Always renders `fallback` (the empty state, or nothing) and, on top of it, the floating
 * checklist launcher. Same rule as the sidebar: the launcher shows while setup is in progress, or not started on
 * an empty project (the setup response's `projectEmpty`), so existing projects are not nagged after an upgrade.
 * A disabled flag, an error or a finished/dismissed setup shows only `fallback`.
 */
export function DashboardGettingStarted({ fallback }: { fallback: ReactNode }) {
  const { setupFeatures } = useAppConfig();
  const project = useProjectContextSafe()?.currentProject ?? null;
  const queryClient = useQueryClient();
  const [dismissing, setDismissing] = useState(false);
  const query = useProjectSetup(setupFeatures.setup ? project?.id : null);

  if (!setupFeatures.setup || !project) return <>{fallback}</>;
  if (query.isPending) return <>{fallback}</>;
  if (query.isError || !query.data) return <>{fallback}</>;
  const { state, checklist, permissions, projectEmpty } = query.data;
  if (!(state.status === "in_progress" || (state.status === "not_started" && projectEmpty))) return <>{fallback}</>;

  const dismiss = async () => {
    // A second click while the first is in flight would send a stale expectedUpdatedAt and show a false error.
    if (dismissing) return;
    setDismissing(true);
    try {
      const res = await updateProjectSetup(project.id, { expectedUpdatedAt: state.updatedAt, status: "dismissed" });
      setProjectSetupData(queryClient, project.id, res);
    } catch (error) {
      // A 409 means the state moved on; refetch so the retry carries the current updatedAt.
      void queryClient.invalidateQueries({ queryKey: getProjectSetupQueryKey(project.id) });
      toast.error(setupWriteErrorMessage(error, "Could not hide the checklist. Try again."));
    } finally {
      setDismissing(false);
    }
  };

  return (
    <>
      {fallback}
      <ChecklistLauncher
        checklist={checklist}
        status={state.status}
        canEdit={permissions.canEdit}
        projectId={project.id}
        onDismiss={dismiss}
        dismissing={dismissing}
      />
    </>
  );
}
