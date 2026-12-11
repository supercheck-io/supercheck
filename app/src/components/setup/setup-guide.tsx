"use client";

import { useEffect, useId, useState } from "react";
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

const GROUPS: ChecklistGroup[] = ["watch", "prove", "fix", "team"];
const openKey = (projectId: string) => `supercheck:setup-launcher-open:${projectId}`;

interface SetupGuideProps {
  checklist: Checklist;
  status: ProjectSetupStatus;
  canEdit: boolean;
  projectId: string;
  onHide?: () => void;
  hiding?: boolean;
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
export function SetupGuide({ checklist, status, canEdit, projectId, onHide, hiding }: SetupGuideProps) {
  const { done, total } = checklist;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const started = status === "in_progress" || done > 0;
  const small = useMediaQuery("(max-width: 639px)");
  const pathname = usePathname();
  const titleId = useId();

  // Open once on the first dashboard visit to a project that has not started (not on small screens, and not on a deep link); after that, remember the last choice per browser.
  // The button mounts only after the setup query resolves in the browser, so reading storage here is safe.
  const [initial] = useState(() => {
    try {
      const saved = localStorage.getItem(openKey(projectId));
      if (saved === null) return { open: !started && !small && pathname === "/", first: true };
      return { open: saved === "1", first: false };
    } catch {
      return { open: false, first: false }; // storage blocked: stay closed
    }
  });
  const [open, setOpenState] = useState(initial.open);

  useEffect(() => {
    try {
      if (initial.first) localStorage.setItem(openKey(projectId), initial.open ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [projectId, initial]);

  const setOpen = (next: boolean) => {
    setOpenState(next);
    try {
      localStorage.setItem(openKey(projectId), next ? "1" : "0");
    } catch {
      /* ignore */
    }
  };

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          data-testid="getting-started-launcher"
          aria-label={`Setup guide, ${done} of ${total} done`}
          className="gap-2 px-2.5 sm:px-3"
        >
          <ProgressRing percent={percent} />
          <span className="hidden sm:inline">Setup guide</span>
          <span className="text-muted-foreground tabular-nums">{done}/{total}</span>
        </Button>
      </SheetTrigger>
      <SheetContent side="right" aria-labelledby={titleId} className="w-full gap-0 sm:max-w-[400px]" data-testid="getting-started-panel">
        <SheetHeader className="gap-2 border-b pr-12">
          <SheetTitle id={titleId}>Setup guide</SheetTitle>
          <SheetDescription>{done} of {total} done</SheetDescription>
          <Progress value={percent} className="h-1.5" aria-label={`Setup progress, ${done} of ${total} done`} />
        </SheetHeader>
        <div className="flex-1 space-y-5 overflow-y-auto p-4">
          {GROUPS.map((group) => {
            const items = checklist.items.filter((item) => item.group === group);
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
              {canEdit ? "Open full setup" : "View checklist"}
            </Link>
          </Button>
          {canEdit && onHide ? (
            <Button variant="ghost" onClick={onHide} disabled={hiding}>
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
 * an empty project (the setup response's `projectEmpty`), so existing projects are not nagged after an upgrade.
 * A disabled flag, an error, a finished or hidden setup, and the setup page itself show nothing.
 */
export function SetupGuideButton() {
  const { setupFeatures } = useAppConfig();
  const project = useProjectContextSafe()?.currentProject ?? null;
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const [hiding, setHiding] = useState(false);
  const onSetupPage = Boolean(pathname?.startsWith("/setup"));
  // The light summary (seeded by the layout) decides whether to show; the full checklist loads only when it does.
  const summary = useProjectSetupSummary(setupFeatures.setup && !onSetupPage ? project?.id : null).data;
  const show = Boolean(summary && (summary.status === "in_progress" || (summary.status === "not_started" && summary.projectEmpty)));
  const query = useProjectSetup(show ? project?.id : null);

  if (!setupFeatures.setup || !project || onSetupPage || !show) return null;
  if (query.isPending || query.isError || !query.data) return null;
  const { state, checklist, permissions, projectEmpty } = query.data;
  if (!(state.status === "in_progress" || (state.status === "not_started" && projectEmpty))) return null;

  const hide = async () => {
    // A second click while the first is in flight would send a stale expectedUpdatedAt and show a false error.
    if (hiding) return;
    setHiding(true);
    try {
      const res = await updateProjectSetup(project.id, { expectedUpdatedAt: state.updatedAt, status: "dismissed" });
      setProjectSetupData(queryClient, project.id, res);
    } catch (error) {
      // A 409 means the state moved on; refetch so the retry carries the current updatedAt.
      void queryClient.invalidateQueries({ queryKey: getProjectSetupQueryKey(project.id) });
      toast.error(setupWriteErrorMessage(error, "Could not hide the guide. Try again."));
    } finally {
      setHiding(false);
    }
  };

  return (
    <SetupGuide
      key={project.id}
      checklist={checklist}
      status={state.status}
      canEdit={permissions.canEdit}
      projectId={project.id}
      onHide={hide}
      hiding={hiding}
    />
  );
}
