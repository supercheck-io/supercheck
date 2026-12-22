import { ChartLine, CircleCheck, Globe, ScrollText, Sparkles, UserRound, type LucideIcon } from "lucide-react";
import { IconChip, type Area } from "./ui";

/**
 * A shortened copy of one incident in our demo project, the same one as in
 * /screenshots/site/incident-workspace-overview.webp. Every value below is in that record: change it only
 * together with the screenshot, and keep the caption that says it is an example.
 */
const steps: { title: string; time?: string; body: string; area: Area; icon: LucideIcon }[] = [
  {
    title: "Alert",
    time: "06:44",
    body: "The Checkout API monitor expects HTTP 200 and got 503.",
    area: "monitor",
    icon: Globe,
  },
  {
    title: "Evidence from Elasticsearch",
    time: "06:45",
    body: "The bookings database connection pool is exhausted: 20 of 20 in use, 5,000 ms wait.",
    area: "ai",
    icon: ScrollText,
  },
  {
    title: "Evidence from Prometheus",
    time: "06:50",
    body: "The checkout-api 5xx rate has risen to about 0.221.",
    area: "ai",
    icon: ChartLine,
  },
  {
    title: "AI evidence brief",
    body: "Suspected: the database connection pool. Confidence 82%, from 37 evidence items. The full investigation was marked inconclusive.",
    area: "ai",
    icon: Sparkles,
  },
  {
    title: "An engineer decides",
    body: "They raise the pool limit from 20 to 40 and roll the checkout-api pods.",
    area: "respond",
    icon: UserRound,
  },
  {
    title: "Recovered",
    time: "07:04",
    body: "Checks pass again and the 5xx rate is back to zero.",
    area: "monitor",
    icon: CircleCheck,
  },
];

export function IncidentExample() {
  return (
    <figure aria-labelledby="incident-example-title" className="rounded-xl border border-fd-border bg-fd-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-fd-border px-5 py-4 sm:px-6">
        <h3 id="incident-example-title" className="font-semibold">
          Checkout API: Monitor down
        </h3>
        <span className="rounded-md border border-fd-border px-2 py-0.5 text-xs font-medium text-fd-muted-foreground">Example</span>
      </div>
      <ol className="px-5 py-5 sm:px-6">
        {steps.map((step) => (
          <li key={step.title} className="group relative flex gap-4 pb-5 last:pb-0">
            <span aria-hidden="true" className="absolute top-9 bottom-0 left-[18px] w-px bg-fd-border group-last:hidden" />
            <IconChip icon={step.icon} area={step.area} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <h4 className="text-sm font-medium">{step.title}</h4>
                {step.time && <span className="text-xs tabular-nums text-fd-muted-foreground">{step.time} UTC</span>}
              </div>
              <p className="mt-0.5 text-sm leading-relaxed text-fd-muted-foreground">{step.body}</p>
            </div>
          </li>
        ))}
      </ol>
      <figcaption className="border-t border-fd-border px-5 py-3 text-xs leading-relaxed text-fd-muted-foreground sm:px-6">
        From our demo project, 22 November 2026, shortened. Evidence briefs are on paid plans.
      </figcaption>
    </figure>
  );
}
