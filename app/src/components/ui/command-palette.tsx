"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { defaultFilter } from "cmdk";
import { ArrowRight, Loader2, TriangleAlert } from "lucide-react";

import { jobStatuses } from "@/components/jobs/data";
import { heartbeatStateLabel } from "@/components/monitors/heartbeat-state-badge";
import { getMonitorStatusConfig } from "@/components/monitors/monitor-status-indicator";
import { SEVERITY_TONES } from "@/components/sre/incidents/incident-ui";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import { useProjectContextSafe } from "@/hooks/use-project-context";
import { AREA_TEXT, NAV } from "@/lib/nav-areas";
import type { SearchGroup, SearchItem, SearchType } from "@/lib/project-search";
import { getRequirementDetailsPath } from "@/lib/requirements/url";
import type { SreSeverity } from "@/lib/sre/alert-severity";

// The limits of GET /api/search.
const MIN_LENGTH = 2;
const MAX_LENGTH = 100;
const TYPING_PAUSE_MS = 200;
/** Marks found items, which the server matched already; everything else goes through cmdk's own matching. */
const FOUND = "found:";

const filter: typeof defaultFilter = (value, search, keywords) => (value.startsWith(FOUND) ? 1 : defaultFilter(value, search, keywords));

type Badge = { label: string; tone: TableBadgeTone };
const JOB_TONES: Record<string, TableBadgeTone> = { running: "info", passed: "success", failed: "danger", error: "warning", blocked: "danger" };

const TYPES: Record<SearchType, {
  heading: string;
  /** Link to the full list. Status pages and schedules have no search field, so theirs says so by not naming the text. */
  all: (text: string) => { label: string; url: string };
  url: (id: string) => string;
  badge?: (state: string) => Badge | undefined;
}> = {
  incidents: {
    heading: "Open incidents",
    all: filtered("open incidents", "/incidents"),
    url: (id) => `/incidents/${id}`,
    badge: (severity) => ({ label: `${severity.toUpperCase()}, open`, tone: SEVERITY_TONES[severity as SreSeverity] }),
  },
  monitors: {
    heading: "Monitors",
    all: filtered("monitors", "/monitors"),
    url: (id) => `/monitors/${id}`,
    badge: (state) => (state === "late" ? { label: heartbeatStateLabel(state), tone: "warning" } : getMonitorStatusConfig(state)),
  },
  tests: { heading: "Tests", all: filtered("tests", "/tests"), url: (id) => `/playground/${id}` },
  jobs: {
    heading: "Jobs",
    all: filtered("jobs", "/jobs"),
    url: (id) => `/jobs/${id}`,
    badge: (state) => ({ label: jobStatuses.find(({ value }) => value === state)?.label ?? "Pending", tone: JOB_TONES[state] ?? "neutral" }),
  },
  services: {
    heading: "Services",
    all: filtered("services", "/services"),
    url: (id) => `/services/${id}`,
    badge: (state) => (state === "deprecated" ? { label: "Deprecated", tone: "warning" } : undefined),
  },
  statusPages: {
    heading: "Status pages",
    all: () => ({ label: "All status pages", url: "/status-pages" }),
    url: (id) => `/status-pages/${id}`,
    badge: pick({ published: { label: "Published", tone: "success" }, draft: { label: "Draft", tone: "neutral" }, archived: { label: "Archived", tone: "slate" } }),
  },
  requirements: {
    heading: "Requirements",
    all: filtered("requirements", "/requirements"),
    url: getRequirementDetailsPath,
    badge: pick({ covered: { label: "Covered", tone: "success" }, failing: { label: "Failing", tone: "danger" }, missing: { label: "No test yet", tone: "neutral" } }),
  },
  onCall: {
    heading: "On-call schedules",
    all: () => ({ label: "All on-call schedules", url: "/on-call?tab=schedules" }),
    url: (id) => `/on-call/schedules/${id}`,
  },
};

function filtered(noun: string, path: string) {
  return (text: string) => ({ label: `All ${noun} with "${text}"`, url: `${path}?q=${encodeURIComponent(text)}` });
}
function pick(badges: Record<string, Badge>) {
  return (state: string) => badges[state];
}

async function fetchSearch(text: string, projectId: string, signal: AbortSignal): Promise<SearchGroup[]> {
  const response = await fetch(`/api/search?q=${encodeURIComponent(text)}`, { headers: { "x-project-id": projectId }, signal });
  if (!response.ok) throw new Error(`Search failed (${response.status})`);
  return ((await response.json()) as { groups: SearchGroup[] }).groups;
}

/** What the project holds under `text`. While a newer answer is on its way, the rows of the last one that still match stay. */
function useProjectSearch(text: string) {
  const projectId = useProjectContextSafe()?.projectId ?? null;
  const [asked, setAsked] = React.useState("");
  React.useEffect(() => {
    const timer = setTimeout(() => setAsked(text), TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const searching = projectId !== null && text.length >= MIN_LENGTH;
  const { data, isError, isFetching, isPlaceholderData } = useQuery({
    queryKey: ["search", projectId, asked],
    queryFn: ({ signal }) => fetchSearch(asked, projectId!, signal),
    enabled: searching && asked.length >= MIN_LENGTH,
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === projectId ? previous : undefined),
    // States change by the minute, and names must not stay in the browser's saved cache.
    staleTime: 0,
    gcTime: 0,
    meta: { persist: false },
    retry: false,
    // Offline it must fail and say so, not wait as if nothing was found.
    networkMode: "always",
    refetchOnWindowFocus: false,
  });

  const settled = searching && asked === text && !isFetching && !isPlaceholderData;
  const groups = React.useMemo(() => {
    if (!searching || !data) return [];
    if (settled) return data;
    const typed = text.toLowerCase();
    const matches = (item: SearchItem) => `${item.name}\n${item.address ?? ""}`.toLowerCase().includes(typed);
    return data.map((group) => ({ ...group, items: group.items.filter(matches) })).filter(({ items }) => items.length > 0);
  }, [searching, data, settled, text]);

  return { groups, pending: searching && !settled, failed: settled && isError, answered: settled && !isError };
}

const MOVE_KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);

/** Inside of the Cmd+K window: what the project holds under the typed name, then the pages and actions in `children`. */
export function CommandPalette({ go, children }: { go: (url: string) => void; children: React.ReactNode }) {
  const [typed, setTyped] = React.useState("");
  const text = typed.trim();
  const { groups, pending, failed, answered } = useProjectSearch(text);

  const root = React.useRef<HTMLDivElement>(null);
  const moved = React.useRef(false);
  // Results arrive above the row cmdk picked while typing. Move to the first one, unless the person has already chosen a row.
  React.useEffect(() => {
    if (!answered || groups.length === 0) return;
    // cmdk puts a new row in the page one render later.
    const timer = setTimeout(() => {
      if (moved.current) return;
      root.current?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      moved.current = false;
    });
    return () => clearTimeout(timer);
  }, [answered, groups]);

  const count = groups.reduce((sum, { items }) => sum + items.length, 0);
  const more = groups.some((group) => group.more);
  const failure = "Your monitors, tests and other items could not be searched.";

  return (
    <>
      <Command
        ref={root}
        className="rounded-lg border-0 shadow-md"
        filter={filter}
        onKeyDown={(event) => {
          // cmdk also moves on Ctrl+N, J, P and K.
          if (MOVE_KEYS.has(event.key) || (event.ctrlKey && "njpk".includes(event.key))) moved.current = true;
        }}
      >
        <CommandInput
          placeholder="Jump to a page or action..."
          maxLength={MAX_LENGTH}
          onValueChange={(value) => {
            moved.current = false;
            setTyped(value);
          }}
        />
        <CommandList onPointerMove={() => { moved.current = true; }}>
          {!failed && <CommandEmpty>{pending ? "Searching..." : "No results found."}</CommandEmpty>}
          {groups.map(({ type, items, more: hasMore, overList }) => {
            const { heading, all, url, badge } = TYPES[type];
            const { icon: Icon, tone } = NAV[type];
            const list = all(text);
            return (
              <CommandGroup key={type} heading={overList ? `${heading}, first ${items.length}. Type more to narrow it down` : heading}>
                {items.map((item) => {
                  const state = item.state ? badge?.(item.state) : undefined;
                  return (
                    <CommandItem key={item.id} value={`${FOUND}${type}:${item.id}`} className="min-h-9" onSelect={() => go(url(item.id))}>
                      <Icon aria-hidden="true" className={`mr-2 h-4 w-4 ${AREA_TEXT[tone]}`} />
                      <span className="min-w-0 truncate" title={item.name}>{item.name}</span>
                      {item.address && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={item.address}>{item.address}</span>}
                      {state && <TableBadge tone={state.tone} compact className="ml-auto shrink-0">{state.label}</TableBadge>}
                    </CommandItem>
                  );
                })}
                {hasMore && !overList && (
                  <CommandItem value={`${FOUND}${type}:all`} className="text-muted-foreground" onSelect={() => go(list.url)}>
                    <ArrowRight aria-hidden="true" className="mr-2 h-4 w-4" />
                    <span className="min-w-0 truncate">{list.label}</span>
                  </CommandItem>
                )}
              </CommandGroup>
            );
          })}
          {children}
        </CommandList>
        {failed && (
          <p className="flex items-center gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
            <TriangleAlert aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-warning" />
            {failure}
          </p>
        )}
        <div className="flex justify-end items-center px-4 py-2 border-t text-xs text-muted-foreground select-none">
          {pending && <Loader2 aria-hidden="true" className="mr-auto h-3.5 w-3.5 animate-spin" />}
          <span className="mr-4">↑↓ Navigate</span>
          <span>↩ Select</span>
        </div>
      </Command>
      <p role="status" className="sr-only">
        {failed && failure}
        {answered && (count === 0 ? "No results in this project" : `${count}${more ? " or more" : ""} ${count === 1 ? "result" : "results"} in this project`)}
      </p>
    </>
  );
}
