"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Loader2 } from "lucide-react";

import { createComponent } from "@/actions/create-component";
import { createStatusPage } from "@/actions/create-status-page";
import { getComponents } from "@/actions/get-components";
import { publishStatusPage } from "@/actions/publish-status-page";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { STATUS_PAGES_QUERY_KEY } from "@/hooks/use-status-pages";
import type { FirstSteps } from "@/lib/first-run/types";
import { PROJECT_HEADER } from "@/lib/project-header";
import { cn } from "@/lib/utils";
import { siteHost } from "./first-monitor";
import { FIRST_STEPS_QUERY_KEY, stepProgress } from "./use-first-steps";

type StepProps<K extends keyof FirstSteps> = { projectId: string; step: NonNullable<FirstSteps[K]>; refresh: () => void };

/** One action at a time, with its error in the step instead of a toast that disappears. */
function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (name: string, action: () => Promise<string | null>) => {
    setBusy(name);
    setError(null);
    setError(await action().catch(() => "Something went wrong. Try again."));
    setBusy(null);
  };
  return { busy, run, error: error ? <p role="alert" className="text-sm text-failure">{error}</p> : null };
}

const Actions = ({ children }: { children: React.ReactNode }) => <div className="flex flex-wrap gap-2">{children}</div>;
const Spinner = () => <Loader2 className="animate-spin" aria-hidden="true" />;

function AlertStep({ projectId, step, refresh }: StepProps<"alert">) {
  const { busy, run, error } = useAction();
  const [sent, setSent] = useState(false);
  const address = step.address ?? "your alert address";
  const send = () =>
    run("send", async () => {
      const res = await fetch(`/api/notification-providers/${step.channelId}/test`, { method: "POST", headers: { [PROJECT_HEADER]: projectId } });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; message?: string };
      if (!res.ok || !body.ok) return body.error ?? body.message ?? "Could not send the test alert. Try again.";
      setSent(true);
      refresh();
      return null;
    });
  if (!step.channelId) {
    return (
      <>
        <p>Make sure an alert reaches you before you need one. Add where alerts should go first.</p>
        <Actions>
          <Button size="sm" asChild>
            <Link href="/notifications">Add an alert channel</Link>
          </Button>
        </Actions>
      </>
    );
  }
  return (
    <>
      <div role="status">
        {sent ? (
          <>
            <p className="font-medium text-foreground">Sent to {address} just now.</p>
            <p>Not there? Look in spam, or change the address.</p>
          </>
        ) : (
          <p>Make sure an alert reaches you before you need one. It goes to {address}.</p>
        )}
      </div>
      {error}
      <Actions>
        <Button size="sm" variant={sent || step.done ? "outline" : "default"} disabled={busy !== null} onClick={send}>
          {busy ? <Spinner /> : null} {sent ? "Send again" : "Send test alert"}
        </Button>
        <Button size="sm" variant="outline" asChild>
          <Link href="/notifications">{sent || error ? "Change address" : "Add Slack or Teams"}</Link>
        </Button>
      </Actions>
    </>
  );
}

function TeamStep({ step }: StepProps<"team">) {
  return (
    <>
      <p>
        So problems don&apos;t wait for one person.
        {step.limit === null ? null : ` You use ${step.used} of ${step.limit} seats.`}
      </p>
      <Actions>
        <Button size="sm" variant={step.done ? "outline" : "default"} asChild>
          <Link href="/org-admin?tab=members">Invite people</Link>
        </Button>
      </Actions>
    </>
  );
}

function OnCallStep({ step }: StepProps<"onCall">) {
  return (
    <>
      <p>On call means one person is woken when something breaks. You take turns, so everyone else can sleep.</p>
      <Actions>
        <Button size="sm" variant={step.done ? "outline" : "default"} asChild>
          <Link href="/on-call">{step.done ? "Open on-call" : "Set up on-call"}</Link>
        </Button>
      </Actions>
      {step.done ? null : <p>This is done once you have sent a test page.</p>}
    </>
  );
}

function StatusPageStep({ projectId, step, refresh, monitor }: StepProps<"statusPage"> & { monitor: FirstSteps["monitor"] }) {
  const router = useRouter();
  const { busy, run, error } = useAction();
  const [review, setReview] = useState<string | null>(null);
  if (step.done) {
    return (
      <>
        <p className="font-medium text-foreground">Your status page is public.</p>
        <Actions>
          <Button size="sm" variant="outline" asChild>
            <Link href="/status-pages">Open status pages</Link>
          </Button>
        </Actions>
      </>
    );
  }
  if (!monitor) {
    return (
      <>
        <p>A public page that tells your users what is working.</p>
        <Actions>
          <Button size="sm" asChild>
            <Link href="/status-pages">Create a status page</Link>
          </Button>
        </Actions>
      </>
    );
  }
  /** The draft page with the first site on it; a second click or a retry uses the same page. */
  const draftPage = async (): Promise<{ id: string; onlySite: boolean } | { problem: string }> => {
    let id = step.draftId;
    if (!id) {
      const made = await createStatusPage({ name: `${siteHost(monitor.target)} status` }, projectId);
      if (!made.success || !made.statusPage) return { problem: made.message ?? "Could not create the status page. Try again." };
      id = made.statusPage.id;
      refresh();
    }
    const existing = await getComponents(id);
    if (!existing.success) return { problem: "Could not read the status page. Try again." };
    if (existing.components.length === 0) {
      const added = await createComponent({
        statusPageId: id,
        name: monitor.name.slice(0, 100),
        monitorIds: [monitor.id],
        status: "operational",
        showcase: true,
        onlyShowIfDegraded: false,
        position: 0,
        aggregationMethod: "worst_case",
        failureThreshold: 1,
      });
      if (!added.success) return { problem: added.message ?? "Could not add your site to the status page. Try again." };
    }
    return { id, onlySite: existing.components.every((c) => c.monitorIds.length === 1 && c.monitorIds[0] === monitor.id) };
  };
  const publish = () =>
    run("publish", async () => {
      const page = await draftPage();
      if ("problem" in page) return page.problem;
      // Someone's own draft must not become public from here.
      if (!page.onlySite) {
        setReview(page.id);
        return "Your draft page shows more than this site. Review it, then publish it there.";
      }
      const published = await publishStatusPage(page.id);
      if (!published.success) return published.message ?? "Could not publish the page. Try again.";
      refresh();
      return null;
    });
  const preview = () =>
    run("preview", async () => {
      const page = await draftPage();
      if ("problem" in page) return page.problem;
      router.push(`/status-pages/${page.id}/public`);
      return null;
    });
  return (
    <>
      <p>A public page that tells your users what is working. It starts with the site you just added.</p>
      {error}
      <Actions>
        {review ? (
          <Button size="sm" asChild>
            <Link href={`/status-pages/${review}`}>Review the page</Link>
          </Button>
        ) : (
          <Button size="sm" disabled={busy !== null} onClick={publish}>
            {busy === "publish" ? <Spinner /> : null} Publish
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={preview}>
          {busy === "preview" ? <Spinner /> : null} Preview
        </Button>
      </Actions>
    </>
  );
}

/** The next steps of a new project. Each opens in place and ticks itself from what really happened. */
export function NextSteps({ projectId, steps }: { projectId: string; steps: FirstSteps }) {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: FIRST_STEPS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: STATUS_PAGES_QUERY_KEY });
  };
  const shared = { projectId, refresh };
  const rows = [
    steps.alert && { key: "alert", title: "Send a test alert", done: steps.alert.done, body: <AlertStep {...shared} step={steps.alert} /> },
    steps.team && { key: "team", title: "Invite your team", done: steps.team.done, body: <TeamStep {...shared} step={steps.team} /> },
    steps.onCall && { key: "on-call", title: "Set up on-call", done: steps.onCall.done, body: <OnCallStep {...shared} step={steps.onCall} /> },
    steps.statusPage && {
      key: "status-page",
      title: "Publish a status page",
      done: steps.statusPage.done,
      body: <StatusPageStep {...shared} step={steps.statusPage} monitor={steps.monitor} />,
    },
  ].filter((row) => row !== undefined);
  // The first open step at the start; after that the person decides, so a step does not close when it ticks.
  const [open, setOpen] = useState(() => rows.find((row) => !row.done)?.key ?? "");
  const { done, total } = stepProgress(steps);

  return (
    <section aria-labelledby="next-steps" className="rounded-xl border" data-testid="next-steps">
      <div className="space-y-3 p-5">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="next-steps" className="text-base font-semibold">
            Next steps
          </h2>
          <span className="text-sm tabular-nums text-muted-foreground">
            {done} of {total} done
          </span>
        </div>
        <Progress value={(done / total) * 100} aria-label="Next steps done" className="h-1.5 bg-muted" indicatorClassName="bg-success" />
      </div>
      <Accordion type="single" collapsible value={open} onValueChange={setOpen}>
        {rows.map((row, index) => (
          <AccordionItem key={row.key} value={row.key} className="border-b-0 border-t px-5">
            <AccordionTrigger className="gap-3 text-sm">
              <span className="flex items-center gap-3 text-left">
                <span
                  aria-hidden="true"
                  className={cn("flex size-6 shrink-0 items-center justify-center rounded-full border text-xs tabular-nums", row.done ? "border-success/30 bg-success/10 text-success" : "text-muted-foreground")}
                >
                  {row.done ? <Check className="size-3.5" /> : index + 1}
                </span>
                <span>
                  {row.title}
                  {row.done ? <span className="sr-only"> (done)</span> : null}
                </span>
              </span>
            </AccordionTrigger>
            <AccordionContent className="space-y-3 pb-5 pl-9 text-muted-foreground">{row.body}</AccordionContent>
          </AccordionItem>
        ))}
      </Accordion>
    </section>
  );
}
