"use client";

import Link from "next/link";

import { WhenItFails } from "@/components/alerts/when-it-fails";
import { IconFact } from "@/components/shared/icon-fact";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { AlertConfig } from "@/db/schema";
import { useMonitorWhenItFails } from "@/hooks/use-monitor-when-it-fails";
import { useProjectContext } from "@/hooks/use-project-context";
import { AREA_TEXT, NAV } from "@/lib/nav-areas";
import { canConfigureOnCall } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";

type Named = { id: string; name: string };

const linkClass = "rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The first by name, cut off when long, and the rest behind "and 2 more", so the line stays one line. */
function NamedLinks({ items, path, all }: { items: Named[]; path: string; all: string }) {
  const [first, ...rest] = items;
  return (
    <span className="flex min-w-0 gap-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <Link href={`${path}/${first!.id}`} className={`min-w-0 truncate ${linkClass}`}>{first!.name}</Link>
        </TooltipTrigger>
        <TooltipContent>{first!.name}</TooltipContent>
      </Tooltip>
      {rest.length > 0 && (
        <Popover>
          <PopoverTrigger className={`shrink-0 cursor-pointer ${linkClass}`}>and {rest.length} more</PopoverTrigger>
          <PopoverContent align="end" aria-label={all} className="max-h-72 w-auto max-w-[min(24rem,calc(100vw-2rem))] overflow-y-auto p-3">
            <ul className="space-y-1.5 text-sm">
              {items.map(({ id, name }) => (
                <li key={id} className="[overflow-wrap:anywhere]"><Link href={`${path}/${id}`} className={linkClass}>{name}</Link></li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
    </span>
  );
}

/** One line in the header of the monitor page: who hears about a failure, and where the monitor is used. */
export function MonitorWhenItFails({ monitorId, alertConfig, mayViewIncidents, mayEdit }: {
  monitorId: string;
  alertConfig?: AlertConfig | null;
  mayViewIncidents: boolean;
  mayEdit: boolean;
}) {
  const { data, isError } = useMonitorWhenItFails(monitorId);
  const { currentProject } = useProjectContext();
  const channels = data?.channels ?? [];
  const alertsOn = Boolean(alertConfig?.enabled && alertConfig.alertOnFailure !== false);
  const action = alertsOn ? "Change" : "Turn on alerts";

  const used = (nav: "services" | "statusPages", label: string, none: string, all: string) => {
    // Null: this person may not see them.
    if (data && !data[nav]) return null;
    const items = data?.[nav];
    return (
      <IconFact icon={NAV[nav].icon} tone={AREA_TEXT[NAV[nav].tone]} label={label} className={items?.length ? undefined : "xl:shrink-0"}>
        {items?.length ? <NamedLinks items={items} path={nav === "services" ? "/services" : "/status-pages"} all={all} /> : items ? none : isError ? "Could not check" : "Checking..."}
      </IconFact>
    );
  };

  return (
    <div className="mt-3">
      <WhenItFails
        oneLine
        config={{ ...alertConfig, notificationProviders: channels.map(({ id }) => id) }}
        channels={channels}
        state={data ? "ready" : isError ? "failed" : "loading"}
        hideChannels={data?.channels === null}
        hideIncidents={!mayViewIncidents}
        canConfigureOnCall={canConfigureOnCall(normalizeRole(currentProject?.userRole))}
        sourceId={monitorId}
        more={<>{used("services", "Part of", "No service", "Services")}{used("statusPages", "Shown on", "No status page", "Status pages")}</>}
        action={mayEdit ? (
          <Button asChild variant="outline" size="sm">
            <Link href={`/monitors/${monitorId}/edit?tab=alerts`} aria-label={alertsOn ? "Change alert settings" : undefined}>{action}</Link>
          </Button>
        ) : (
          // Like Edit above: off while permissions load and for someone who may not edit, so nothing moves.
          <Button variant="outline" size="sm" disabled title="You can't edit this monitor">{action}</Button>
        )}
      />
    </div>
  );
}
