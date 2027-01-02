"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BellOff, CalendarDays, ChevronLeft, Pencil, RefreshCw, Trash2, TriangleAlert, UserPlus, X } from "lucide-react";

import { ConfirmDelete } from "@/components/on-call/confirm-delete";
import { CoverDialog } from "@/components/on-call/cover-dialog";
import { RemoveCover } from "@/components/on-call/remove-cover";
import { withGaps } from "@/components/on-call/calendar-days";
import { emailOnlyText, personName, rotationText, shiftRange, shiftStart, shiftTime, timeLeft, usedByText } from "@/components/on-call/format";
import { PanelState } from "@/components/on-call/panel-state";
import { personLook } from "@/components/on-call/person-tone";
import { ScheduleCalendar } from "@/components/on-call/schedule-calendar";
import { ScheduleForm } from "@/components/on-call/schedule-form";
import { ShiftPerson } from "@/components/on-call/schedules-panel";
import { PageHeader } from "@/components/shared/page-header";
import { useNow } from "@/components/sre/incidents/incident-age";
import { SectionTitle } from "@/components/sre/incidents/incident-ui";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { InfoPopover } from "@/components/ui/info-popover";
import { Progress } from "@/components/ui/progress";
import { TableBadge } from "@/components/ui/table-badge";
import { useAppConfig } from "@/hooks/use-app-config";
import { useOnCallSave, useSchedule, type Schedule } from "@/hooks/use-on-call";
import { ACTION_ICON } from "@/lib/action-icons";
import { NAV } from "@/lib/nav-areas";
import { cn } from "@/lib/utils";
import { useSession } from "@/utils/auth-client";

const COVERS_SHOWN = 3;

/** The person's colour next to their name, as in the calendar. */
function PersonDot({ look }: { look: { fill: string } | null }) {
  return <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full", look ? look.fill : "border border-dashed border-destructive")} />;
}

function NowOnCall({ schedule, currentUserId }: { schedule: Schedule; currentUserId: string | undefined }) {
  const now = useNow();
  const shift = schedule.onCallNow;
  const [start, end] = shift ? [Date.parse(shift.startsAt), Date.parse(shift.endsAt)] : [0, 0];
  return (
    <>
      <SectionTitle id="oc-now" as="h2" icon={NAV.onCall.icon} tone={NAV.onCall.tone}>On call now</SectionTitle>
      {shift ? (
        <div className="mt-1.5 space-y-1.5 text-sm">
          <div className="text-base font-medium"><ShiftPerson shift={shift} currentUserId={currentUserId} /></div>
          <Progress value={Math.round(((end - now) / (end - start)) * 100)} indicatorClassName={personLook(schedule)(shift.person.id).fill} className="bg-muted" aria-label="Time left in this shift" aria-valuetext={timeLeft(shift.endsAt, now)} />
          <p className="flex flex-wrap justify-between gap-x-3 tabular-nums text-muted-foreground"><span>Until {shiftTime(shift.endsAt)}</span><span>{timeLeft(shift.endsAt, now)}</span></p>
        </div>
      ) : <p className="mt-2 text-sm text-muted-foreground"><span className="font-medium text-destructive">Nobody.</span> Add people to this schedule, or add cover.</p>}
    </>
  );
}

function NextShifts({ schedule, currentUserId }: { schedule: Schedule; currentUserId: string | undefined }) {
  const now = useNow();
  const look = personLook(schedule);
  // Gaps a day less than the server sends, so that time passing on an open page is not shown as "Nobody".
  const until = now + 29 * 86_400_000;
  const shifts = schedule.shifts ?? [];
  type Listed = NonNullable<Schedule["shifts"]>[number];
  const next = withGaps<Schedule["members"][number], Listed>(shifts, now, until).concat(shifts.filter((shift) => Date.parse(shift.startsAt) >= until)).filter((shift) => Date.parse(shift.startsAt) > now);
  return (
    <>
      <SectionTitle id="oc-shifts" as="h2" icon={RefreshCw} tone="slate">Next shifts</SectionTitle>
      {next.length ? (
        <ol tabIndex={0} aria-labelledby="oc-shifts" className="-mx-2 mt-1 rounded-sm px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:h-0 xl:min-h-16 xl:grow xl:overflow-y-auto">
          {next.map((shift) => (
            <li key={shift.startsAt} title={`${shift.person ? personName(shift.person, currentUserId) : "Nobody"}, ${shiftRange(shift)}`} className="flex items-center gap-2 py-1.5 text-sm">
              <PersonDot look={shift.person && look(shift.person.id)} />
              <span className={cn("min-w-0 truncate font-medium", !shift.person && "text-destructive")}>{shift.person ? personName(shift.person, currentUserId) : "Nobody"}</span>
              {"cover" in shift && shift.cover && <TableBadge tone="info" compact>Cover</TableBadge>}
              <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{shiftStart(shift.startsAt, schedule)}</span>
            </li>
          ))}
        </ol>
      ) : <p className="mt-2 text-sm text-muted-foreground">No shifts in the next 30 days.</p>}
      <div className="mt-2 space-y-1 border-t pt-2 text-sm text-muted-foreground">
        {schedule.members.length > 0 && <p>Order: {schedule.members.map((member) => personName(member, currentUserId)).join(", then ")}</p>}
        <p>{usedByText(schedule) ? `Used by: ${usedByText(schedule)}` : "Not used by an escalation policy yet, so it pages nobody."}</p>
      </div>
    </>
  );
}

/** One schedule: who is on call now, the order, cover, and the next 30 days. */
export function ScheduleDetail({ id, canManage }: { id: string; canManage: boolean }) {
  const router = useRouter();
  const query = useSchedule(id);
  const { save, pending } = useOnCallSave();
  const { isMobileAppEnabled } = useAppConfig();
  const currentUserId = useSession().data?.user?.id;
  const [open, setOpen] = useState<"edit" | "cover" | "delete" | null>(null);
  const [removing, setRemoving] = useState<Schedule["covers"][number] | null>(null);
  const [allCovers, setAllCovers] = useState(false);
  const close = () => setOpen(null);

  return (
    <PanelState query={query} what="This schedule">
      {({ schedule }) => (
        <div className="flex flex-1 flex-col gap-4">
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

          {/* Above both columns and never in a scroll area: these say why someone may not be woken. */}
          {schedule.unavailable.length > 0 && (
            <Alert variant="warning">
              <TriangleAlert className="h-4 w-4" />
              <AlertDescription>{schedule.unavailable.map((member) => personName(member, currentUserId)).join(", ")} can no longer work on incidents in any project. {schedule.members.every((member) => schedule.unavailable.some((away) => away.id === member.id)) ? "Nobody is left in this rotation, so pages skip it unless someone covers." : "Someone else is paged in their turn."} {canManage ? "Edit the schedule to replace them." : "Ask an organization admin to change the schedule."}</AlertDescription>
            </Alert>
          )}
          {schedule.noPhone.length > 0 && (
            <Alert variant="warning">
              <BellOff className="h-4 w-4" />
              <AlertDescription>{schedule.noPhone.map((member) => personName(member, currentUserId)).join(", ")} can only be paged by email. {emailOnlyText(isMobileAppEnabled)}</AlertDescription>
            </Alert>
          )}
          {schedule.quietPhone.length > 0 && (
            <Alert variant="warning">
              <BellOff className="h-4 w-4" />
              <AlertDescription>Silent mode can mute pages on the phone of {schedule.quietPhone.map((member) => personName(member, currentUserId)?.replace(/^You$/, "you")).join(", ")}. On an iPhone, keep the ring switch on during a shift. On Android, let On-call pages through Do Not Disturb.</AlertDescription>
            </Alert>
          )}
          {schedule.usedBy.filter((project) => project.skipped.length > 0).map((project) => (
            <Alert key={project.id} variant="warning">
              <TriangleAlert className="h-4 w-4" />
              <AlertDescription>
                {schedule.members.every((member) => [...project.skipped, ...schedule.unavailable].some((away) => away.id === member.id))
                  ? `Nobody in this rotation can work on incidents in ${project.name}. Add someone who can, or its pages skip this schedule.`
                  : `${project.skipped.map((member) => personName(member, currentUserId)).join(", ")} cannot work on incidents in ${project.name}. In their turn, its pages go to the next person.`}
              </AlertDescription>
            </Alert>
          ))}

          <ScheduleCalendar
            schedule={schedule}
            canCover={schedule.canCover}
            currentUserId={currentUserId}
            side={(day) => (
              <>
                <section aria-labelledby="oc-now" className="order-first px-4 py-3 xl:order-none"><NowOnCall schedule={schedule} currentUserId={currentUserId} /></section>
                <section aria-labelledby="oc-day" className="px-4 pb-1 pt-3">
                  <SectionTitle id="oc-day" as="h2" icon={CalendarDays} tone="blue">{day.title}</SectionTitle>
                  {day.content}
                </section>
                {schedule.covers.length > 0 && (
                  <section aria-labelledby="oc-cover" className="px-4 pb-1 pt-3">
                    <SectionTitle id="oc-cover" as="h2" icon={UserPlus} tone="slate" count={schedule.covers.length}>Cover</SectionTitle>
                    <ul className="divide-y">
                      {(allCovers ? schedule.covers : schedule.covers.slice(0, COVERS_SHOWN)).map((cover) => (
                        <li key={cover.id} className="flex items-center gap-2 py-1.5 text-sm">
                          <PersonDot look={personLook(schedule)(cover.person.id)} />
                          <span className="min-w-0 flex-1" title={`${personName(cover.person, currentUserId)}, ${shiftRange(cover)}`}><span className="block truncate font-medium">{personName(cover.person, currentUserId)}</span><span className="block text-xs tabular-nums text-muted-foreground">{shiftRange(cover)}</span></span>
                          {schedule.canCover && <Button type="button" variant="ghost" size="icon" className="h-8 w-8" disabled={pending} aria-label={`Remove cover by ${cover.person.name}`} onClick={() => setRemoving(cover)}><X className="h-4 w-4" /></Button>}
                        </li>
                      ))}
                    </ul>
                    {schedule.covers.length > COVERS_SHOWN && <Button type="button" variant="ghost" size="sm" className="-ml-3" aria-expanded={allCovers} onClick={() => setAllCovers(!allCovers)}>{allCovers ? "Show fewer" : `Show all ${schedule.covers.length}`}</Button>}
                  </section>
                )}
                <section aria-labelledby="oc-shifts" className="flex flex-1 flex-col px-4 py-3"><NextShifts schedule={schedule} currentUserId={currentUserId} /></section>
              </>
            )}
          />

          {open === "edit" && <ScheduleForm schedule={schedule} onClose={close} />}
          {open === "cover" && <CoverDialog schedule={schedule} shift={schedule.onCallNow ?? undefined} onClose={close} />}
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
