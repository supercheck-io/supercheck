import Link from "next/link";

import { formatAgo } from "@/components/sre/incidents/incident-age";
import { TableBadge } from "@/components/ui/table-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatTimestamp } from "@/lib/date-utils";
import type { TestLastResult } from "@/lib/test-last-result";

const MAX_NAMES = 5;

function usedBy(one: string, many: string, names: string[]): string | null {
  if (names.length === 0) return null;
  const more = names.length - MAX_NAMES;
  return `${names.length === 1 ? one : many}: ${names.slice(0, MAX_NAMES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Problems first. A test without any result comes last. */
export function lastResultRank(result: TestLastResult | null | undefined): number | undefined {
  if (!result) return undefined;
  if (!result.used) return 4;
  return result.latest ? { failed: 0, unknown: 1, passed: 2 }[result.latest.outcome] : 3;
}

/** How the test did in its latest job run or monitor check, and who uses it. */
export function LastResultCell({ result }: { result?: TestLastResult | null }) {
  const plain = "whitespace-nowrap text-sm text-muted-foreground";
  // Absent or null: the query failed.
  if (!result) return <span className={plain} title="Could not be loaded. Reload the page to try again.">Unavailable</span>;
  if (!result.used) return <span className={plain} title="No job or monitor uses this test, so it never runs by itself">Not scheduled</span>;

  const { latest } = result;
  const uses = [usedBy("Job", "Jobs", result.jobs), usedBy("Monitor", "Monitors", result.monitors)].filter((line) => line !== null);
  const notes = [
    ...(latest?.outcome === "unknown" ? ["The latest run has no result for this test"] : []),
    ...(latest ? [formatTimestamp(latest.at)] : []),
    ...uses,
  ];
  const content = (
    <>
      {latest?.outcome === "passed" || latest?.outcome === "failed" ? (
        <TableBadge tone={latest.outcome === "passed" ? "success" : "danger"} compact>{latest.outcome === "passed" ? "Passed" : "Failed"}</TableBadge>
      ) : (
        <span className="text-sm text-muted-foreground">{latest ? "No result" : "No recent result"}</span>
      )}
      {latest && <span className="text-xs text-muted-foreground tabular-nums">{formatAgo(latest.at)}</span>}
    </>
  );
  const className = "inline-flex items-center gap-1.5 whitespace-nowrap rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  if (notes.length === 0) return <span className={className}>{content}</span>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* Without a link it is still a tab stop, so the note opens by keyboard too. */}
        {latest?.href ? <Link href={latest.href} className={`${className} hover:underline`}>{content}</Link> : <span tabIndex={0} className={className}>{content}</span>}
      </TooltipTrigger>
      <TooltipContent className="max-w-80 space-y-0.5 break-words">
        {notes.map((note) => <p key={note}>{note}</p>)}
      </TooltipContent>
    </Tooltip>
  );
}
