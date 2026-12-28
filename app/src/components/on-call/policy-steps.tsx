import { ArrowRight, CalendarClock, MessageSquare, Repeat, ShieldCheck, UserRound, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { formatDuration } from "@/components/maintenance/format";
import { nextPersonText } from "@/components/on-call/format";
import type { Policy } from "@/hooks/use-on-call";

const ICON: Record<Policy["steps"][number]["targetType"], LucideIcon> = { schedule: CalendarClock, user: UserRound, channel: MessageSquare };
const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** One link of the chain, after the wait that leads to it. */
function Link({ wait, icon: Icon, number, children }: { wait?: number; icon: LucideIcon; number?: number; children: ReactNode }) {
  return (
    <li className="flex min-w-0 max-w-full items-center gap-2">
      {wait !== undefined && (
        <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
          <ArrowRight className="size-3.5" aria-hidden />
          <span><span className="sr-only">after </span>{formatDuration(wait)}</span>
          <ArrowRight className="size-3.5" aria-hidden />
        </span>
      )}
      <span className="flex min-w-0 items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-sm">
        {number && <span className="grid size-5 shrink-0 place-items-center rounded-full bg-muted text-xs font-medium tabular-nums">{number}</span>}
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 break-words">{children}</span>
      </span>
    </li>
  );
}

/** The steps of a policy in order, with the wait before each, and who is paged when nobody acknowledges. */
export function PolicySteps({ policy }: { policy: Policy }) {
  const last = policy.steps.at(-1);
  return (
    <ol aria-label={`Steps of ${policy.name}`} className="flex flex-wrap items-center gap-2">
      {policy.steps.map((step, index) => (
        <Link key={index} number={index + 1} icon={ICON[step.targetType]} wait={index ? policy.steps[index - 1]!.waitMinutes : undefined}>
          {!step.targetName ? "Someone removed" : step.next ? capital(nextPersonText(step.targetName)) : step.targetName}
        </Link>
      ))}
      {policy.repeatCount > 0 && <Link icon={Repeat} wait={last?.waitMinutes}>{policy.repeatCount === 1 ? "Repeat once" : `Repeat ${policy.repeatCount} times`}</Link>}
      <Link icon={ShieldCheck} wait={last?.waitMinutes}>Project admins</Link>
    </ol>
  );
}
