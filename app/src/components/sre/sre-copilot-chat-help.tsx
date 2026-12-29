"use client";

import { CircleHelp, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export function CopilotChatHelp() {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-1.5 text-muted-foreground"
          aria-label="Open Copilot chat help"
        >
          <CircleHelp className="h-4 w-4" />
          <span className="hidden sm:inline">Chat help</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Using Copilot chat</DialogTitle>
          <DialogDescription>
            Ask about symptoms, incident evidence, and the next diagnostic
            checks. Copilot never changes your systems.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5 text-sm">
          <section aria-labelledby="copilot-help-ask">
            <h3
              id="copilot-help-ask"
              className="mb-2 font-medium text-foreground"
            >
              Good questions to ask
            </h3>
            <ul className="list-disc space-y-1.5 pl-5 text-muted-foreground">
              <li>Which monitors are down, and since when?</li>
              <li>Why did the last run of the checkout job fail?</li>
              <li>What facts support the leading hypothesis?</li>
              <li>Which evidence is missing or contradictory?</li>
              <li>What read-only check should I run next, and why?</li>
            </ul>
          </section>

          <section aria-labelledby="copilot-help-sources">
            <h3
              id="copilot-help-sources"
              className="mb-2 font-medium text-foreground"
            >
              What Copilot can use
            </h3>
            <ul className="list-disc space-y-1.5 pl-5 text-muted-foreground">
              <li>
                Your current project&apos;s tests, jobs, runs, monitors,
                incidents, status pages and services, as far as your role can
                view them. Answers link to the items they name.
              </li>
              <li>
                Ask about a service, an error, or the text you paste. Copilot
                can query available integrations in your current project.
              </li>
              <li>
                Opening Copilot from an incident adds saved evidence from that
                incident and keeps live queries scoped to its linked service.
              </li>
              <li>
                <strong className="text-foreground">Live sources</strong> is on
                by default when you have integration access. Turn it off to answer
                from conversation text and available saved evidence only.
              </li>
            </ul>
          </section>

          <section aria-labelledby="copilot-help-evidence">
            <h3
              id="copilot-help-evidence"
              className="mb-2 font-medium text-foreground"
            >
              Where answers come from
            </h3>
            <ul className="list-disc space-y-1.5 pl-5 text-muted-foreground">
              <li>
                Copilot should distinguish verified facts, user-provided
                context, assumptions, and missing evidence.
              </li>
              <li>
                If evidence is unavailable, it should say so and suggest the
                next safe checks instead of presenting invented values.
              </li>
              <li>
                The line above each answer lists what Copilot looked up. Select
                it to see each lookup and what it found.
              </li>
            </ul>
          </section>

          <div className="rounded-lg border bg-muted/30 p-3 text-muted-foreground">
            <div className="mb-1 flex items-center gap-2 font-medium text-foreground">
              <ShieldCheck className="h-4 w-4" />
              Asks before any change
            </div>
            Copilot can acknowledge, assign or resolve incidents and schedule,
            end, extend or cancel maintenance, if your role allows it. Each
            change shows as a card, and nothing changes until you confirm it.
            It cannot restart workloads, edit configuration or delete data.
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
