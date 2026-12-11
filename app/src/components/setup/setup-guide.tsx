"use client";

import { useEffect, useId, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { IconChip } from "@/components/ui/icon-chip";
import { Progress } from "@/components/ui/progress";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useAppConfig } from "@/hooks/use-app-config";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useProjectContextSafe } from "@/hooks/use-project-context";
import { getProjectSetupQueryKey, setProjectSetupData, setupWriteErrorMessage, updateProjectSetup, useProjectSetup, useProjectSetupSummary } from "@/hooks/use-project-setup";
import { CHECKLIST_GROUP_TITLES, type Checklist, type ChecklistGroup } from "@/lib/setup/checklist";
import { CHECKLIST_ICONS } from "./setup-checklist";
import type { ProjectSetupStatus } from "@/db/schema/project-setup";

const noop = () => () => {};
const GROUPS: ChecklistGroup[] = ["watch", "prove", "fix", "team"];
const openKey = (projectId: string) => `supercheck:setup-launcher-open:${projectId}`;

interface SetupGuideProps {
  projectId: string;
  /** From the light summary: all the trigger needs, so the full checklist loads only when the sheet opens. */
  summary: { status: ProjectSetupStatus; done: number; total: number };
}

function ProgressRing({ percent }: { percent: number }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 18 18" className="size-[18px] shrink-0 -rotate-90" aria-hidden="true">
      <circle cx="9" cy="9" r={r} fill="none" strokeWidth="2.5" className="stroke-muted-foreground/25" />
      <circle
        cx="9" cy="9" r={r} fill="none" strokeWidth="2.5" strokeLinecap="round"
        className="stroke-primary motion-safe:transition-[stroke-dashoffset]"
        strokeDasharray={c} strokeDashoffset={c * (1 - percent / 100)}
      />
    </svg>
  );
}

/** Top-bar button that opens the setup checklist in a right-hand sheet. */
export function SetupGuide({ projectId, summary }: SetupGuideProps) {
  const { done, total } = summary;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const small = useMediaQuery("(max-width: 639px)");
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const titleId = useId();
  const [hiding, setHiding] = useState(false);

  // Auto-open once, on the first dashboard visit to a project that has not started setup (not on small screens or deep links).
  // Only an explicit open or close is stored, so a reload never reopens it; the mount effect only marks the automatic open as seen.
  const shouldAutoOpen = () => {
    try {
      return localStorage.getItem(openKey(projectId)) === null && summary.status === "not_started" && !small && pathname === "/";
    } catch {
      return false; // storage blocked: stay closed
    }
  };
  const [autoOpened, setAutoOpened] = useState(shouldAutoOpen);
  const [open, setOpenState] = useState(autoOpened);
  // The guide lives in the shared layout, so a first load on another page never re-runs the initializer: check again on arriving at the dashboard.
  const [seenPath, setSeenPath] = useState(pathname);
  if (pathname !== seenPath) {
    setSeenPath(pathname);
    if (!open && shouldAutoOpen()) {
      setAutoOpened(true);
      setOpenState(true);
    }
  }
  // The full checklist is fetched only once the sheet is (about to be) open.
  const query = useProjectSetup(open ? projectId : null);
  const data = query.data;

  useEffect(() => {
    try {
      if (autoOpened) localStorage.setItem(openKey(projectId), "1");
    } catch {
      /* ignore */
    }
  }, [autoOpened, projectId]);

  const setOpen = (next: boolean) => {
    // Only an explicit open changes `modal`; flipping it while the automatic sheet animates out would remount it as modal and move focus.
    if (next) setAutoOpened(false);
    setOpenState(next);
    try {
      localStorage.setItem(openKey(projectId), "1");
    } catch {
      /* ignore */
    }
  };

  const hide = async () => {
    // A second click while the first is in flight would send a stale expectedUpdatedAt and show a false error.
    if (hiding || !data) return;
    setHiding(true);
    try {
      const res = await updateProjectSetup(projectId, { expectedUpdatedAt: data.state.updatedAt, status: "dismissed" });
      setProjectSetupData(queryClient, projectId, res);
      try {
        localStorage.removeItem(openKey(projectId));
      } catch {
        /* ignore */
      }
    } catch (error) {
      // A 409 means the state moved on; refetch so the retry carries the current updatedAt.
      void queryClient.invalidateQueries({ queryKey: getProjectSetupQueryKey(projectId) });
      toast.error(setupWriteErrorMessage(error, "Could not hide the guide. Try again."));
    } finally {
      setHiding(false);
    }
  };

  const checklist = data?.checklist;
  // Once the full checklist is loaded it is the fresher source for the counts shown in the sheet.
  const sheetDone = checklist?.done ?? done;
  const sheetTotal = checklist?.total ?? total;
  const sheetPercent = sheetTotal === 0 ? 0 : Math.round((sheetDone / sheetTotal) * 100);
  const canEdit = data?.permissions.canEdit;
  return (
    // The automatic open is not modal: no overlay, no scroll lock and no focus change, so the dashboard stays usable.
    <Sheet open={open} onOpenChange={setOpen} modal={!autoOpened}>
      <SheetTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          data-testid="getting-started-launcher"
          aria-label={`Setup guide ${done}/${total}`}
          className="gap-2 px-2.5 sm:px-3"
        >
          <ProgressRing percent={percent} />
          <span className="hidden sm:inline">Setup guide</span>
          <span className="text-muted-foreground tabular-nums">{done}/{total}</span>
        </Button>
      </SheetTrigger>
      <SheetContent
        side="right"
        aria-labelledby={titleId}
        className="w-full gap-0 sm:max-w-[400px]"
        data-testid="getting-started-panel"
        onOpenAutoFocus={(e) => autoOpened && e.preventDefault()}
      >
        <SheetHeader className="gap-2 border-b pr-12">
          <SheetTitle id={titleId}>Setup guide</SheetTitle>
          <SheetDescription>{sheetDone} of {sheetTotal} done</SheetDescription>
          <Progress value={sheetPercent} className="h-1.5" aria-label={`Setup progress, ${sheetDone} of ${sheetTotal} done`} />
        </SheetHeader>
        <div className="flex-1 space-y-5 overflow-y-auto p-4">
          {!checklist ? (
            <p className="px-2 text-sm text-muted-foreground">{query.isError ? "Could not load the checklist." : "Loading…"}</p>
          ) : null}
          {GROUPS.map((group) => {
            const items = (checklist?.items ?? []).filter((item) => item.group === group);
            if (items.length === 0) return null;
            return (
              <section key={group} aria-label={CHECKLIST_GROUP_TITLES[group]} className="space-y-1">
                <h3 className="px-2 pb-1 text-sm font-semibold">{CHECKLIST_GROUP_TITLES[group]}</h3>
                <ul>
                  {items.map((item) => {
                    const icon = CHECKLIST_ICONS[item.key];
                    return (
                      <li key={item.key}>
                        {item.done ? (
                          <div className="flex items-center gap-3 px-2 py-2 text-sm text-muted-foreground">
                            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted" aria-hidden="true">
                              <Check className="size-3.5" />
                            </span>
                            <span className="min-w-0 flex-1 truncate">{item.title}</span>
                            <span className="sr-only">(done)</span>
                          </div>
                        ) : (
                          <Link
                            href={item.href}
                            onClick={() => setOpen(false)}
                            className="flex items-center gap-3 rounded-md px-2 py-2 text-sm transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          >
                            {icon ? <IconChip icon={icon.icon} tone={icon.tone} size="sm" /> : null}
                            <span className="min-w-0 flex-1 truncate">{item.title}</span>
                            <span className="sr-only">(not done)</span>
                            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          </Link>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
        <SheetFooter className="border-t">
          <Button asChild>
            <Link href={`/setup?project=${projectId}`} onClick={() => setOpen(false)}>
              {canEdit === false ? "View checklist" : "Open full setup"}
            </Link>
          </Button>
          {canEdit ? (
            <Button variant="ghost" onClick={hide} disabled={hiding || !data}>
              Hide guide
            </Button>
          ) : null}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

/**
 * Top-bar slot (D15). Same rule as the sidebar: the button shows while setup is in progress, or not started on
 * an empty project, so existing projects are not nagged after an upgrade. It renders from the light summary
 * (seeded by the layout); the full checklist loads only when the sheet opens. A disabled flag, an error, a
 * finished or hidden setup, and the setup page itself show nothing.
 */
export function SetupGuideButton() {
  const { setupFeatures } = useAppConfig();
  const project = useProjectContextSafe()?.currentProject ?? null;
  const pathname = usePathname();
  const onSetupPage = Boolean(pathname?.startsWith("/setup"));
  const query = useProjectSetupSummary(setupFeatures.setup && !onSetupPage ? project?.id : null);
  const summary = query.data;
  // The summary is seeded by the layout, so the button would render on the server, where storage and media queries are unknown.
  // Wait for hydration so the automatic-open decision always sees the browser.
  const hydrated = useSyncExternalStore(noop, () => true, () => false);

  if (!setupFeatures.setup || !project || onSetupPage) return null;
  // Hold the button's place while the summary loads (or until hydration) so the header does not shift.
  if (!summary || !hydrated) return query.isPending || !hydrated ? <div className="h-8 w-9 sm:w-[8.5rem]" aria-hidden="true" /> : null;
  if (!(summary.status === "in_progress" || (summary.status === "not_started" && summary.projectEmpty))) return null;
  return <SetupGuide key={project.id} projectId={project.id} summary={summary} />;
}
