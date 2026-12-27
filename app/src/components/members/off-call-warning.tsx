import { TriangleAlert } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { shiftTime } from "@/components/on-call/format";
import type { OffCall } from "@/hooks/use-on-call";

/** What a schedule is left with, in a line for the projects without anyone and one for each that is still covered. */
export function nobodyLeftTexts({ projects, nobodyLeft }: OffCall): string[] {
  const empty = nobodyLeft.filter((left) => !left.coveredUntil).map((left) => left.project);
  return [
    ...(empty.length ? [`Nobody else is on call${empty.length < projects.length ? ` in ${empty.join(", ")}` : ""}`] : []),
    ...nobodyLeft.flatMap((left) => (left.coveredUntil ? [`Covered in ${left.project} until ${shiftTime(left.coveredUntil)}, then nobody is on call`] : [])),
  ];
}

/** Before a change to someone's access: the schedules that would stop paging them. Nothing when there are none. */
export function OffCallWarning({ name, schedules, failed }: { name: string; schedules?: OffCall[]; failed?: boolean }) {
  if (failed) {
    return (
      <Alert variant="warning">
        <TriangleAlert className="h-4 w-4" />
        <AlertDescription>Could not check the on-call schedules. {name} may stop being paged after this change.</AlertDescription>
      </Alert>
    );
  }
  if (!schedules?.length) return null;
  const nobodyLeft = schedules.some((schedule) => schedule.nobodyLeft.length > 0);
  return (
    <Alert variant="warning">
      <TriangleAlert className="h-4 w-4" />
      <AlertTitle className="leading-snug break-words">{name} will no longer be on call for:</AlertTitle>
      <AlertDescription className="space-y-2">
        <ul tabIndex={0} aria-label="On-call schedules" className="max-h-40 space-y-2 overflow-y-auto rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
          {schedules.map((schedule) => (
            <li key={schedule.id} className="break-words">
              <span className="font-medium">{schedule.name}</span>
              <span className="text-muted-foreground"> in {schedule.projects.join(", ")}</span>
              {nobodyLeftTexts(schedule).map((text) => <span key={text} className="block font-medium text-warning">{text}</span>)}
            </li>
          ))}
        </ul>
        <p>{nobodyLeft ? "To keep someone on call, first add another person to the schedule." : "Others on the schedule are paged instead."}</p>
      </AlertDescription>
    </Alert>
  );
}
