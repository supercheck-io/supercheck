"use client";

import { useMemo } from "react";
import { Clock } from "lucide-react";

import { describeSchedule, viewerTimeZone } from "@/lib/describe-schedule";

/** The schedule in plain words, in the viewer's own time. */
export default function NextRunDisplay({ cronExpression }: { cronExpression: string | null | undefined }) {
  const cron = cronExpression?.trim();
  const text = useMemo(() => (cron ? (describeSchedule(cron, viewerTimeZone()) ?? "Next run: No date") : null), [cron]);
  if (!text) return null;

  return (
    <p role="status" data-testid="schedule-in-words" className="mt-2 flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
      <Clock aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-type-blue" />
      {text}
    </p>
  );
}
