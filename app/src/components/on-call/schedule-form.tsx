"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";

import { weekdayOptions } from "@/components/on-call/format";
import { PeopleOrder } from "@/components/on-call/people-order";
import { useDiscardDialog } from "@/components/on-call/use-discard-dialog";
import { localTimeZone, TimeZonePicker } from "@/components/shared/time-zone-picker";
import { Button } from "@/components/ui/button";
import { FormSheet, FormSheetBody, FormSheetContent, FormSheetDescription, FormSheetFooter, FormSheetForm, FormSheetHeader, FormSheetTitle } from "@/components/ui/form-sheet";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useOnCallPeople, useOnCallSave, type Person, type Schedule } from "@/hooks/use-on-call";
import { useRBACPermissions } from "@/hooks/use-rbac-permissions";

/** Creates a schedule, or edits the one given. */
export function ScheduleForm({ schedule, onClose, onSaved }: { schedule?: Schedule; onClose: () => void; onSaved?: (id: string) => void }) {
  const people = useOnCallPeople();
  const { canManageMember } = useRBACPermissions();
  const { save, pending } = useOnCallSave();
  const viewersNotOnCall = people.data?.viewersNotOnCall ?? 0;
  const pendingInvitations = people.data?.pendingInvitations ?? 0;
  const [name, setName] = useState(schedule?.name ?? "");
  const [rotation, setRotation] = useState<Schedule["rotation"]>(schedule?.rotation ?? "weekly");
  const [weekday, setWeekday] = useState(String(schedule?.handoffWeekday ?? 1));
  const [time, setTime] = useState(schedule?.handoffTime ?? "09:00");
  const [timezone, setTimezone] = useState(() => schedule?.timezone ?? localTimeZone());
  const [members, setMembers] = useState<Person[]>(schedule?.members ?? []);
  const values = { name: name.trim(), rotation, handoffTime: time, handoffWeekday: rotation === "weekly" ? Number(weekday) : null, timezone, memberIds: members.map((member) => member.id) };
  const [initial] = useState(() => JSON.stringify(values));
  const { close, dialog } = useDiscardDialog(JSON.stringify(values) !== initial, "This schedule", onClose);
  const blocker = !values.name ? "Add a name." : !time ? "Pick the time the shift changes." : members.length === 0 ? "Add at least one person." : null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (blocker || pending) return;
    // An edit sends only what changed: resending the same rotation could move the current shift.
    // Compared with what this form opened with: the page refreshes behind it, and someone else's change must not be undone.
    const before: Record<string, unknown> = schedule ? JSON.parse(initial) : {};
    const changed = Object.fromEntries(Object.entries(values).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])));
    if (schedule && Object.keys(changed).length === 0) return onClose();
    const result = await save<{ schedule: Schedule }>(schedule ? "PATCH" : "POST", schedule ? `/api/on-call/schedules/${schedule.id}` : "/api/on-call/schedules", changed, { success: schedule ? "Schedule saved" : "Schedule created" });
    if (!result) return;
    onClose();
    onSaved?.(result.schedule.id);
  };

  return (
    <FormSheet open onOpenChange={(open) => !open && !pending && close()}>
      <FormSheetContent>
        <FormSheetHeader>
          <FormSheetTitle>{schedule ? "Edit schedule" : "New schedule"}</FormSheetTitle>
          <FormSheetDescription>People take turns in this order. The next one is told when their shift starts.</FormSheetDescription>
        </FormSheetHeader>
        <FormSheetForm onSubmit={submit}>
          <FormSheetBody className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="oc-name">Name</Label>
              <Input id="oc-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Primary" maxLength={100} />
            </div>
            <div className={`grid gap-4 ${rotation === "weekly" ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
              <div className="space-y-2">
                <Label htmlFor="oc-rotation">Changes</Label>
                <Select value={rotation} onValueChange={(value) => setRotation(value as Schedule["rotation"])}>
                  <SelectTrigger id="oc-rotation" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="weekly">Every week</SelectItem>
                    <SelectItem value="daily">Every day</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {rotation === "weekly" && (
                <div className="space-y-2">
                  <Label htmlFor="oc-weekday">On</Label>
                  <Select value={weekday} onValueChange={setWeekday}>
                    <SelectTrigger id="oc-weekday" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{weekdayOptions.map((day) => <SelectItem key={day.value} value={day.value}>{day.label}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              )}
              <div className="space-y-2">
                <Label htmlFor="oc-time">At</Label>
                <Input id="oc-time" type="time" value={time} onChange={(event) => setTime(event.target.value)} />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="oc-timezone">Time zone</Label>
              <TimeZonePicker id="oc-timezone" value={timezone} onChange={setTimezone} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="oc-add-person">People, in order</Label>
              <PeopleOrder id="oc-add-person" members={members} onChange={setMembers} people={people} candidates={people.data?.people ?? []} />
              <p className="text-xs text-muted-foreground">Anyone who can work on incidents in at least one project can be on call.</p>
              {viewersNotOnCall > 0 && (
                <p className="text-xs text-muted-foreground">
                  {viewersNotOnCall === 1 ? "1 viewer can't be on call." : `${viewersNotOnCall} viewers can't be on call.`}{" "}
                  {canManageMember && <>Change their role under <Link href="/org-admin?tab=members" className="font-medium underline underline-offset-4">Members</Link>.</>}
                </p>
              )}
              {pendingInvitations > 0 && (
                <p className="text-xs text-muted-foreground">
                  {pendingInvitations === 1
                    ? "1 person hasn't accepted the invitation yet. You can add them once they join."
                    : `${pendingInvitations} people haven't accepted the invitation yet. You can add them once they join.`}
                </p>
              )}
            </div>
          </FormSheetBody>
          <FormSheetFooter>
            {blocker && <p id="oc-blocker" className="mr-auto text-xs text-muted-foreground">{blocker}</p>}
            <Button type="button" variant="outline" onClick={close} disabled={pending}>Cancel</Button>
            <Button type="submit" disabled={pending || Boolean(blocker)} aria-describedby={blocker ? "oc-blocker" : undefined}>
              {pending && <Loader2 className="h-4 w-4 animate-spin" />}
              {schedule ? "Save changes" : "Create schedule"}
            </Button>
          </FormSheetFooter>
        </FormSheetForm>
        {dialog}
      </FormSheetContent>
    </FormSheet>
  );
}
