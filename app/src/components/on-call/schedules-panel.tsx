"use client";

import { useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarClock, Plus, TriangleAlert } from "lucide-react";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { personName, shiftTime } from "@/components/on-call/format";
import type { PanelProps } from "@/components/on-call/on-call-tabs";
import { PanelState } from "@/components/on-call/panel-state";
import { ScheduleForm } from "@/components/on-call/schedule-form";
import { DataTable } from "@/components/sre/data-table/data-table";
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
      <UserCell name={personName(shift.person, currentUserId)} userId={shift.person.id} />
      {shift.cover && <TableBadge tone="info" compact>Cover</TableBadge>}
    </span>
  );
}

const PHONE_COLUMNS = { next: false, usedBy: false };
const ALL_COLUMNS = {};

const columns: ColumnDef<Schedule>[] = [
  {
    accessorKey: "name",
    header: "Schedule",
    meta: { fill: true },
    cell: ({ row }) => <div className="flex min-w-0 items-center gap-2"><Link href={`/on-call/schedules/${row.original.id}`} className="block truncate rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={row.original.name}>{row.original.name}</Link>{(row.original.unavailable.length > 0 || row.original.usedBy.some((project) => project.skipped.length > 0)) && <span className="inline-flex shrink-0 items-center gap-1 text-xs text-warning" title="Needs a change"><TriangleAlert className="h-3.5 w-3.5" aria-hidden /><span className="sr-only sm:not-sr-only">Needs a change</span></span>}</div>,
  },
  {
    id: "now",
    header: "On call now",
    cell: ({ row, table }) => row.original.onCallNow
      ? <ShiftPerson shift={row.original.onCallNow} currentUserId={(table.options.meta as { currentUserId?: string }).currentUserId} />
      : <TableBadge tone="warning">Nobody</TableBadge>,
  },
  { id: "until", header: "Until", cell: ({ row }) => <span className="whitespace-nowrap tabular-nums">{row.original.onCallNow ? shiftTime(row.original.onCallNow.endsAt) : "-"}</span> },
  {
    id: "next",
    header: "Next",
    cell: ({ row, table }) => row.original.next ? <ShiftPerson shift={row.original.next} currentUserId={(table.options.meta as { currentUserId?: string }).currentUserId} /> : <span className="text-muted-foreground">-</span>,
  },
  {
    id: "usedBy",
    header: "Used by",
    cell: ({ row }) => {
      const projects = row.original.usedBy.map((project) => project.name).join(", ");
      return projects ? <span className="block max-w-56 truncate" title={projects}>{projects}</span> : <TableBadge tone="neutral">Not used</TableBadge>;
    },
  },
];

export function SchedulesPanel({ canConfigure, canManage, header }: PanelProps) {
  const router = useRouter();
  const schedules = useSchedules();
  const policies = usePolicies();
  const isMobile = useIsMobile();
  const currentUserId = useSession().data?.user?.id;
  const [creating, setCreating] = useState(false);
  const create = canManage ? <Button type="button" onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New schedule</Button> : undefined;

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
            initialColumnVisibility={isMobile ? PHONE_COLUMNS : ALL_COLUMNS}
            minWidthClassName={isMobile ? "min-w-0" : "min-w-[760px]"}
            meta={{ currentUserId }}
          />
          </>
        )}
      </PanelState>
      {canConfigure && Boolean(schedules.data?.schedules.length) && policies.data?.policies.every((policy) => !policy.wholeProject && policy.services.length === 0) && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3">
          <p className="min-w-0 flex-1 basis-56 text-sm text-muted-foreground">This project pages nobody yet. Set up an escalation policy for the project or a service, then send a test page.</p>
          <Button asChild variant="outline" size="sm"><Link href="/on-call?tab=policies">Set up a policy</Link></Button>
        </div>
      )}
      {creating && <ScheduleForm onClose={() => setCreating(false)} onSaved={(id) => router.push(`/on-call/schedules/${id}`)} />}
    </div>
  );
}
