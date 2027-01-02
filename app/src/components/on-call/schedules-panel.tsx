"use client";

import { useEffect, useState } from "react";
import type { CellContext, ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CalendarClock, PhoneOff, Plus, TriangleAlert } from "lucide-react";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { personName, shiftTime, usedByText } from "@/components/on-call/format";
import type { PanelProps } from "@/components/on-call/on-call-tabs";
import { PanelState } from "@/components/on-call/panel-state";
import { ScheduleForm } from "@/components/on-call/schedule-form";
import { ShiftStrip } from "@/components/on-call/shift-strip";
import { DataTable } from "@/components/sre/data-table/data-table";
import { useNow } from "@/components/sre/incidents/incident-age";
import { Button } from "@/components/ui/button";
import { TableBadge } from "@/components/ui/table-badge";
import { UserCell } from "@/components/ui/user-cell";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePolicies, useSchedules, type Schedule, type Shift } from "@/hooks/use-on-call";
import { useSession } from "@/utils/auth-client";

/** Who has a shift: "You" for the viewer, and whether they cover for someone. */
export function ShiftPerson({ shift, currentUserId }: { shift: Shift; currentUserId: string | undefined }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <UserCell name={personName(shift.person, currentUserId)} userId={shift.person.id} image={shift.person.image} />
      {shift.cover && <TableBadge tone="info" compact>Cover</TableBadge>}
    </span>
  );
}

const PHONE_COLUMNS = { name: false, now: false, until: false, days: false, next: false, usedBy: false };
const WIDE_COLUMNS = { phone: false };

type Meta = { currentUserId?: string; now: number };
type CellProps = CellContext<Schedule, unknown>;
const metaOf = ({ table }: CellProps) => table.options.meta as unknown as Meta;

const Name = ({ schedule }: { schedule: Schedule }) => <div className="flex min-w-0 flex-wrap items-center gap-x-2"><Link href={`/on-call/schedules/${schedule.id}`} className="block max-w-full truncate rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={schedule.name}>{schedule.name}</Link>{(schedule.unavailable.length > 0 || schedule.usedBy.some((project) => project.skipped.length > 0)) && <span className="inline-flex shrink-0 items-center gap-1 text-xs text-warning"><TriangleAlert className="h-3.5 w-3.5" aria-hidden />Needs a change</span>}</div>;
const Covered = ({ schedule }: { schedule: Schedule }) => schedule.onCallNow ? <TableBadge tone="success" compact>On call</TableBadge> : <TableBadge tone="danger" compact>Nobody</TableBadge>;

/** One schedule in the width of a phone: who and until when, who follows, and the days ahead. */
function PhoneCell(props: CellProps) {
  const schedule = props.row.original;
  const { currentUserId, now } = metaOf(props);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2"><Name schedule={schedule} /><Covered schedule={schedule} /></div>
      {schedule.onCallNow && <div className="flex items-center justify-between gap-3"><ShiftPerson shift={schedule.onCallNow} currentUserId={currentUserId} /><span className="shrink-0 tabular-nums text-muted-foreground">until {shiftTime(schedule.onCallNow.endsAt)}</span></div>}
      <ShiftStrip schedule={schedule} now={now} currentUserId={currentUserId} />
      {schedule.next && <p className="truncate text-muted-foreground" title={schedule.next.person.name}>Next: {personName(schedule.next.person, currentUserId)}</p>}
    </div>
  );
}

const columns: ColumnDef<Schedule>[] = [
  { id: "phone", header: "Schedule", meta: { fill: true }, cell: PhoneCell },
  { accessorKey: "name", header: "Schedule", meta: { fill: true, fillMinClass: "min-w-40" }, cell: ({ row }) => <Name schedule={row.original} /> },
  {
    id: "now",
    header: "On call now",
    cell: (props) => <span className="flex max-w-56 items-center gap-2"><Covered schedule={props.row.original} />{props.row.original.onCallNow && <ShiftPerson shift={props.row.original.onCallNow} currentUserId={metaOf(props).currentUserId} />}</span>,
  },
  { id: "until", header: "Until", cell: ({ row }) => <span className="whitespace-nowrap tabular-nums">{row.original.onCallNow ? shiftTime(row.original.onCallNow.endsAt) : "-"}</span> },
  { id: "days", header: "Next 14 days", cell: (props) => <div className="w-40"><ShiftStrip schedule={props.row.original} now={metaOf(props).now} currentUserId={metaOf(props).currentUserId} /></div> },
  {
    id: "next",
    header: "Next",
    cell: (props) => props.row.original.next ? <div className="max-w-40"><ShiftPerson shift={props.row.original.next} currentUserId={metaOf(props).currentUserId} /></div> : <span className="text-muted-foreground">-</span>,
  },
  {
    id: "usedBy",
    header: "Used by",
    cell: ({ row }) => {
      const projects = usedByText(row.original);
      return projects ? <span className="block max-w-56 truncate" title={projects}>{projects}</span> : <TableBadge tone="neutral">Not used</TableBadge>;
    },
  },
];

export function SchedulesPanel({ canConfigure, canManage, paging, header }: PanelProps & { paging: boolean }) {
  const router = useRouter();
  const schedules = useSchedules();
  const policies = usePolicies();
  const isMobile = useIsMobile();
  const currentUserId = useSession().data?.user?.id;
  const now = useNow();
  const [creating, setCreating] = useState(false);
  // ?new=1 (the Create menu, Cmd+K) opens the form once and leaves the address, so Back never reopens an empty form.
  // Not without on-call in the plan: the page's notice says why.
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const asked = canManage && paging && searchParams.get("new") === "1";
  const [wasAsked, setWasAsked] = useState(false);
  if (asked !== wasAsked) {
    setWasAsked(asked);
    if (asked) setCreating(true);
  }
  useEffect(() => {
    if (!asked) return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete("new");
    router.replace(`${pathname}?${params}`, { scroll: false });
  }, [asked, pathname, router, searchParams]);
  // Without policies too, the introduction takes the place of this panel, and would drop an open form. Not when this tab was asked for.
  const requested = searchParams.has("tab");
  const settled = Boolean(requested || schedules.data?.schedules.length || policies.data);
  const create = canManage && settled ? <Button type="button" onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New schedule</Button> : undefined;

  return (
    <div className="space-y-4">
      {header(schedules.data?.schedules.length ? create : undefined)}
      <PanelState query={schedules} what="Schedules">
        {({ schedules: list }) => list.length === 0 ? (
          <DashboardEmptyState
            className="min-h-[420px]"
            title="No on-call schedule yet"
            description="A schedule says who is on call and when the next person takes over. Every project can use it in an escalation policy."
            icon={<CalendarClock className="h-10 w-10" />}
            action={create}
          />
        ) : (
          <>
          <p className="text-sm text-muted-foreground">Shared by all projects in this organization.{!canManage && " Owners and admins can change them."}</p>
          <DataTable
            columns={columns}
            data={list}
            entityLabel="schedules"
            onRowClick={(row) => router.push(`/on-call/schedules/${row.original.id}`)}
            initialColumnVisibility={isMobile ? PHONE_COLUMNS : WIDE_COLUMNS}
            minWidthClassName={isMobile ? "min-w-0" : "min-w-[900px]"}
            meta={{ currentUserId, now }}
          />
          </>
        )}
      </PanelState>
      {canConfigure && Boolean(schedules.data?.schedules.length) && policies.data?.policies.every((policy) => !policy.wholeProject && policy.services.length === 0) && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning/5 px-4 py-3">
          <PhoneOff className="h-4 w-4 shrink-0 text-warning" aria-hidden />
          <p className="min-w-0 flex-1 basis-56 text-sm text-muted-foreground"><span className="font-medium text-foreground">This project pages nobody yet.</span> Set up an escalation policy for the project or a service, then send a test page.</p>
          <Button asChild variant="outline" size="sm"><Link href="/on-call?tab=policies">Set up a policy</Link></Button>
        </div>
      )}
      {creating && <ScheduleForm onClose={() => setCreating(false)} onSaved={(id) => router.push(`/on-call/schedules/${id}`)} />}
    </div>
  );
}
