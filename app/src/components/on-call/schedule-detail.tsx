"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BellOff, ChevronLeft, Pencil, RefreshCw, Trash2, TriangleAlert, UserPlus, X } from "lucide-react";

import { ConfirmDelete } from "@/components/on-call/confirm-delete";
import { CoverDialog } from "@/components/on-call/cover-dialog";
import { RemoveCover } from "@/components/on-call/remove-cover";
import { personName, rotationText, shiftRange, shiftTime, usedByText } from "@/components/on-call/format";
import { PanelState } from "@/components/on-call/panel-state";
import { ScheduleCalendar } from "@/components/on-call/schedule-calendar";
import { ScheduleForm } from "@/components/on-call/schedule-form";
import { ShiftPerson } from "@/components/on-call/schedules-panel";
import { PageHeader } from "@/components/shared/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { InfoPopover } from "@/components/ui/info-popover";
import { useOnCallSave, useSchedule, type Schedule } from "@/hooks/use-on-call";
import { ACTION_ICON } from "@/lib/action-icons";
import { NAV } from "@/lib/nav-areas";
import { useSession } from "@/utils/auth-client";

/** One schedule: who is on call now, the order, cover, and the next 30 days. */
export function ScheduleDetail({ id, canManage }: { id: string; canManage: boolean }) {
  const router = useRouter();
  const query = useSchedule(id);
  const { save, pending } = useOnCallSave();
  const currentUserId = useSession().data?.user?.id;
  const [open, setOpen] = useState<"edit" | "cover" | "delete" | null>(null);
  const [removing, setRemoving] = useState<Schedule["covers"][number] | null>(null);
  const close = () => setOpen(null);

  return (
    <PanelState query={query} what="This schedule">
      {({ schedule }) => (
        <div className="space-y-6">
          <PageHeader
            title={schedule.name}
            icon={NAV.onCall.icon}
            tone={NAV.onCall.tone}
            description={rotationText(schedule)}
            titleAdornment={
              <InfoPopover
                label="About schedules"
                title="Rotation and cover"
                items={[
                  { icon: RefreshCw, title: "Rotation", description: "People take turns in order. The next person takes over at each handoff." },
                  { icon: UserPlus, title: "Cover", description: "Someone else is on call for a set time. The rotation does not change. If covers overlap, the newest one counts." },
                ]}
                learnMoreHref="https://supercheck.io/docs/app/investigate/on-call#schedules-and-cover"
              />
            }
            actions={
              <>
                <Button asChild variant="outline" size="icon" className="h-9 w-9"><Link href="/on-call" aria-label="Back to schedules"><ChevronLeft className="h-4 w-4" /></Link></Button>
                {canManage && <Button type="button" variant="outline" onClick={() => setOpen("delete")}><Trash2 className={`h-4 w-4 ${ACTION_ICON.delete}`} />Delete</Button>}
                {canManage && <Button type="button" variant="outline" onClick={() => setOpen("edit")}><Pencil className={`h-4 w-4 ${ACTION_ICON.edit}`} />Edit</Button>}
                {schedule.canCover && <Button type="button" onClick={() => setOpen("cover")}><UserPlus className="h-4 w-4" />Add cover</Button>}
              </>
            }
          />

          <section aria-labelledby="oc-now" className="rounded-lg border p-4">
            <h2 id="oc-now" className="text-sm font-semibold">On call now</h2>
            {schedule.onCallNow ? (
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-base font-medium">
                <ShiftPerson shift={schedule.onCallNow} currentUserId={currentUserId} />
                <span className="text-sm font-normal text-muted-foreground">until {shiftTime(schedule.onCallNow.endsAt)}</span>
              </div>
            ) : <p className="mt-2 text-sm text-muted-foreground">Nobody. Add people to this schedule, or add cover.</p>}
            {schedule.unavailable.length > 0 && (
              <Alert variant="warning" className="mt-3">
                <TriangleAlert className="h-4 w-4" />
                <AlertDescription>{schedule.unavailable.map((member) => personName(member, currentUserId)).join(", ")} can no longer work on incidents in any project. Someone else is paged in their turn. {canManage ? "Edit the schedule to replace them." : "Ask an organization admin to change the schedule."}</AlertDescription>
              </Alert>
            )}
            {schedule.noPhone.length > 0 && (
              <Alert variant="warning" className="mt-3">
                <BellOff className="h-4 w-4" />
                <AlertDescription>{schedule.noPhone.map((member) => personName(member, currentUserId)).join(", ")} can only be paged by email. To be woken, sign in to the Supercheck mobile app and allow alerts in its settings.</AlertDescription>
              </Alert>
            )}
            {schedule.quietPhone.length > 0 && (
              <Alert variant="warning" className="mt-3">
                <BellOff className="h-4 w-4" />
                <AlertDescription>Silent mode can mute pages on the phone of {schedule.quietPhone.map((member) => personName(member, currentUserId)?.replace(/^You$/, "you")).join(", ")}. On an iPhone, keep the ring switch on during a shift. On Android, let On-call pages through Do Not Disturb.</AlertDescription>
              </Alert>
            )}
            {schedule.usedBy.filter((project) => project.skipped.length > 0).map((project) => (
              <Alert key={project.id} variant="warning" className="mt-3">
                <TriangleAlert className="h-4 w-4" />
                <AlertDescription>
                  {schedule.members.every((member) => [...project.skipped, ...schedule.unavailable].some((away) => away.id === member.id))
                    ? `Nobody in this rotation can work on incidents in ${project.name}. Add someone who can, or its pages skip this schedule.`
                    : `${project.skipped.map((member) => personName(member, currentUserId)).join(", ")} cannot work on incidents in ${project.name}. In their turn, its pages go to the next person.`}
                </AlertDescription>
              </Alert>
            ))}
            {schedule.members.length > 0 && (
              <p className="mt-3 text-sm text-muted-foreground">Order: {schedule.members.map((member) => personName(member, currentUserId)).join(", then ")}</p>
            )}
            <p className="mt-1 text-sm text-muted-foreground">{usedByText(schedule) ? `Used by: ${usedByText(schedule)}` : "Not used by an escalation policy yet, so it pages nobody."}</p>
          </section>

          {schedule.covers.length > 0 && (
            <section aria-labelledby="oc-cover" className="space-y-2">
              <h2 id="oc-cover" className="text-sm font-semibold">Cover</h2>
              <ul className="divide-y rounded-lg border">
                {schedule.covers.map((cover) => (
                  <li key={cover.id} className="flex items-center gap-2 px-4 py-2 text-sm">
                    <span className="min-w-0 flex-1"><span className="font-medium">{personName(cover.person, currentUserId)}</span> <span className="tabular-nums text-muted-foreground">{shiftRange(cover)}</span></span>
                    {schedule.canCover && <Button type="button" variant="ghost" size="icon" className="h-8 w-8" disabled={pending} aria-label={`Remove cover by ${cover.person.name}`} onClick={() => setRemoving(cover)}><X className="h-4 w-4" /></Button>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <ScheduleCalendar schedule={schedule} canCover={schedule.canCover} currentUserId={currentUserId} />

          <section aria-labelledby="oc-shifts" className="space-y-2">
            <h2 id="oc-shifts" className="text-sm font-semibold">Upcoming shifts</h2>
            {schedule.shifts?.length ? (
              <ol className="divide-y rounded-lg border">
                {schedule.shifts.map((shift) => (
                  <li key={shift.startsAt} className="grid gap-x-4 gap-y-1 px-4 py-2.5 text-sm sm:grid-cols-[minmax(0,1fr)_auto]">
                    <ShiftPerson shift={shift} currentUserId={currentUserId} />
                    <span className="tabular-nums text-muted-foreground">{shiftRange(shift)}</span>
                  </li>
                ))}
              </ol>
            ) : <p className="text-sm text-muted-foreground">No shifts in the next 30 days.</p>}
            <p className="text-xs text-muted-foreground">Shift times are shown in your time zone.</p>
          </section>

          {open === "edit" && <ScheduleForm schedule={schedule} onClose={close} />}
          {open === "cover" && <CoverDialog schedule={schedule} onClose={close} />}
          {removing && <RemoveCover scheduleId={schedule.id} cover={removing} currentUserId={currentUserId} onClose={() => setRemoving(null)} />}
          {open === "delete" && (
            <ConfirmDelete
              title={`Delete “${schedule.name}”?`}
              description="The rotation and its cover are removed. A schedule used by an escalation policy cannot be deleted."
              action="Delete schedule"
              onClose={close}
              onConfirm={async () => { if (await save("DELETE", `/api/on-call/schedules/${schedule.id}`, undefined, { success: "Schedule deleted" })) router.push("/on-call"); }}
            />
          )}
        </div>
      )}
    </PanelState>
  );
}
