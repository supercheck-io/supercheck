import Link from "next/link";

import { SEVERITY_TONES } from "@/components/sre/incidents/incident-sidebar";
import { TableBadge } from "@/components/ui/table-badge";
import { UserCell } from "@/components/ui/user-cell";
import type { OpenMonitorIncident } from "@/lib/sre/incident-resources";

const LINK = "rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The open incident of a monitor; `incidents` comes most severe first, then oldest. */
export function OpenIncidentLink({ incidents }: { incidents: OpenMonitorIncident[] }) {
  const [first, ...rest] = incidents;
  if (!first) return null;
  return (
    <div data-testid="monitor-open-incident" className="mt-1 flex h-8 w-fit min-w-0 max-w-full items-center gap-2 rounded-md border px-2 text-sm">
      <Link href={`/incidents/${first.id}`} title={first.title} className={`flex min-w-0 items-center gap-2 ${LINK}`}>
        <TableBadge tone={SEVERITY_TONES[first.severity]} compact className="uppercase">{first.severity}</TableBadge>
        <span className="max-w-32 truncate font-medium 2xl:max-w-56">{first.title}</span>
      </Link>
      <UserCell
        name={first.assignee?.name}
        userId={first.assignee?.id}
        image={first.assignee?.image}
        className="max-w-32 shrink-0 text-xs"
        avatarClassName="h-5 w-5"
      />
      {rest.length > 0 && (
        <Link href="/incidents" className={`shrink-0 text-xs text-muted-foreground ${LINK}`}>+{rest.length} more</Link>
      )}
    </div>
  );
}
