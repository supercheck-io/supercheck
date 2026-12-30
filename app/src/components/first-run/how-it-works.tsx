import { Wrench } from "lucide-react";

import { IconChip } from "@/components/ui/icon-chip";
import { NAV } from "@/lib/nav-areas";

const STAGES = [
  { icon: NAV.monitors.icon, tone: NAV.monitors.tone, title: "A check fails", text: "Your site is down, or a page is broken." },
  { icon: NAV.incidents.icon, tone: NAV.incidents.tone, title: "An incident opens", text: "One place to see what went wrong and who has it." },
  { icon: NAV.onCall.icon, tone: NAV.onCall.tone, title: "Someone is paged", text: "The person on call is woken, not everyone." },
  { icon: Wrench, tone: "automate", title: "You fix it", text: "Checks pass again. Then resolve the incident." },
  { icon: NAV.statusPages.icon, tone: NAV.statusPages.tone, title: "Your users know", text: "Your status page shows what is working." },
] as const;

/** The one picture of how Supercheck works: a row where there is room, a column in a narrow space. */
export function HowItWorks() {
  return (
    <div className="@container">
    <ol className="grid gap-5 @xl:grid-cols-5 @xl:gap-3" data-testid="how-it-works">
      {STAGES.map((stage, index) => (
        <li key={stage.title} className="relative flex gap-3 @xl:flex-col @xl:items-center @xl:text-center">
          {index < STAGES.length - 1 ? (
            <span aria-hidden="true" className="absolute left-6 top-12 -bottom-5 border-l border-dashed @xl:bottom-auto @xl:left-[calc(50%+1.75rem)] @xl:right-[calc(-50%+1rem)] @xl:top-6 @xl:border-l-0 @xl:border-t" />
          ) : null}
          <IconChip icon={stage.icon} tone={stage.tone} size="lg" />
          <span className="min-w-0 space-y-1 self-center @xl:self-auto">
            <span className="block text-sm font-semibold">{stage.title}</span>
            <span className="block text-xs leading-relaxed text-muted-foreground">{stage.text}</span>
          </span>
        </li>
      ))}
    </ol>
    </div>
  );
}
