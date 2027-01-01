"use client";

import React, { useMemo } from "react";
import { Clock } from "lucide-react";
import { localTimeZone } from "@/components/shared/time-zone-picker";
import { describeSchedule } from "@/lib/describe-schedule";

interface NextRunDisplayProps {
  cronExpression: string | null | undefined;
}

/** The schedule in plain words and in the reader's own time zone. */
const NextRunDisplay: React.FC<NextRunDisplayProps> = ({ cronExpression }) => {
  const cron = cronExpression?.trim();
  const text = useMemo(() => (cron ? describeSchedule(cron, localTimeZone()) : null), [cron]);

  if (!cron) return null;

  return (
    <div role="status" className="mt-2 flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2.5 text-sm">
      <Clock aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-automate" />
      <span>{text ?? "Next run: No date"}</span>
    </div>
  );
};

export default NextRunDisplay;
