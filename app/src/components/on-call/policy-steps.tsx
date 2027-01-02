import { ArrowRight, CalendarClock, MessageSquare, Repeat, ShieldCheck, UserRound, type LucideIcon } from "lucide-react";

import { formatDuration } from "@/components/maintenance/format";
import { nextPersonText } from "@/components/on-call/format";
import { IconFact } from "@/components/shared/icon-fact";
import type { Policy } from "@/hooks/use-on-call";

/** Orange is on-call, blue is people, indigo is a channel: the same as in the docs and the phone app. */
export const TARGET_LOOK: Record<Policy["steps"][number]["targetType"] | "repeat" | "admins", { icon: LucideIcon; tone: string }> = {
  schedule: { icon: CalendarClock, tone: "text-respond" },
  user: { icon: UserRound, tone: "text-type-blue" },
  channel: { icon: MessageSquare, tone: "text-communicate" },
  repeat: { icon: Repeat, tone: "text-type-slate" },
  admins: { icon: ShieldCheck, tone: "text-type-blue" },
};
const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** Who is paged, in order: when, then who. */
export function PageOrder({ label, steps }: { label: string; steps: { type: keyof typeof TARGET_LOOK; when: string; who: string }[] }) {
  return (
    <ol aria-label={label} className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-5">
      {steps.map(({ type, when, who }, index) => (
        <li key={index} className="flex min-w-0 max-w-full items-center gap-5">
          {index > 0 && <ArrowRight className="size-3.5 shrink-0 text-muted-foreground max-sm:hidden" aria-hidden />}
          <IconFact plain {...TARGET_LOOK[type]} label={when}>{who}</IconFact>
        </li>
      ))}
    </ol>
  );
}

/** The steps of a policy in order, with the wait before each, and who is paged when nobody acknowledges. */
export function PolicySteps({ policy }: { policy: Policy }) {
  const after = (minutes = 0) => `After ${formatDuration(minutes)}`;
  const last = after(policy.steps.at(-1)?.waitMinutes);
  return (
    <PageOrder
      label={`Steps of ${policy.name}`}
      steps={[
        ...policy.steps.map((step, index) => ({
          type: step.targetType,
          when: index ? after(policy.steps[index - 1]!.waitMinutes) : "At once",
          who: !step.targetName ? "Someone removed" : step.next ? capital(nextPersonText(step.targetName)) : step.targetName,
        })),
        ...(policy.onePersonRounds ? [{ type: "repeat" as const, when: last, who: `Repeat, up to ${policy.onePersonRounds} rounds in all` }] : policy.repeatCount > 0 ? [{ type: "repeat" as const, when: last, who: policy.repeatCount === 1 ? "Repeat once" : `Repeat ${policy.repeatCount} times` }] : []),
        { type: "admins", when: last, who: "Project admins" },
      ]}
    />
  );
}
