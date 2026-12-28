"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useOnCallPeople, useOnCallSave, type Schedule } from "@/hooks/use-on-call";
import { zonedTimeToUtc } from "@/lib/maintenance/occurrence";
import { useSession } from "@/utils/auth-client";

/** "2026-01-05T09:00", the value of a datetime-local input, for an instant in `timeZone`. */
export const localInputValue = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(at).replace(" ", "T");

const instant = (value: string, timeZone: string) => {
  const [date, time] = value.split("T");
  return date && time ? zonedTimeToUtc(date, time.slice(0, 5), timeZone) : null;
};

/** Someone else takes over for a while. Times are entered in the schedule's zone, whatever the browser's is. */
export function CoverDialog({ schedule, shift: openedFrom, onClose }: { schedule: Schedule; /** The shift it was opened from: gives the times, and is refused once someone else changed it. */ shift?: { startsAt: string; endsAt: string; person: { id: string } | null; coverId: string | null }; onClose: () => void }) {
  const people = useOnCallPeople();
  const currentUserId = useSession().data?.user?.id;
  const { save, pending } = useOnCallSave();
  // Kept while it is open: the page around it goes on reading.
  const [shift] = useState(openedFrom);
  const [now] = useState(() => new Date());
  const [userId, setUserId] = useState("");
  const [start] = useState(() => (shift && new Date(shift.startsAt) > now ? new Date(shift.startsAt) : new Date(Math.floor(now.getTime() / 60_000) * 60_000)));
  const [end] = useState(() => (shift ? new Date(shift.endsAt) : new Date(start.getTime() + 86_400_000)));
  const [from, setFrom] = useState(() => localInputValue(start, schedule.timezone));
  const [until, setUntil] = useState(() => localInputValue(end, schedule.timezone));
  // A time nobody changed stays the exact one: when clocks go back, an hour comes twice and reads the same.
  const exact = (value: string, given: Date) => (value === localInputValue(given, schedule.timezone) ? given : instant(value, schedule.timezone));
  const startsAt = exact(from, start);
  const endsAt = exact(until, end);
  // Clocks that go forward skip an hour: the time would be saved as another one.
  const skipped = [[from, startsAt], [until, endsAt]].some(([value, at]) => at instanceof Date && localInputValue(at, schedule.timezone) !== value);
  const blocker = !userId ? "Pick who covers." : !startsAt || !endsAt ? "Fill in both times." : skipped ? "That time does not exist on this day, because the clocks go forward. Pick another one." : endsAt <= startsAt ? "The end must be after the start." : endsAt <= now ? "The end must be in the future." : null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (blocker || pending) return;
    const shown = shift ? `?${new URLSearchParams({ shownUserId: shift.person?.id ?? "", shownCoverId: shift.coverId ?? "", shownFrom: shift.startsAt, shownTo: shift.endsAt })}` : "";
    if (await save("POST", `/api/on-call/schedules/${schedule.id}/covers${shown}`, { userId, startsAt: startsAt!.toISOString(), endsAt: endsAt!.toISOString() }, { success: "Cover added" })) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add cover</DialogTitle>
          <DialogDescription>This person is on call for {schedule.name} instead of the rotation. Times are in {schedule.timezone}.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="cover-person">Who covers</Label>
            <Select value={userId} onValueChange={setUserId}>
              <SelectTrigger id="cover-person" className="w-full"><SelectValue placeholder={people.error ? "People could not be loaded" : "Pick a person"} /></SelectTrigger>
              <SelectContent>{(people.data?.people ?? []).map((person) => <SelectItem key={person.id} value={person.id}>{person.id === currentUserId ? `${person.name} (you)` : person.name}{person.emailOnly && ", email only"}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="cover-from">From</Label>
              <Input id="cover-from" type="datetime-local" value={from} onChange={(event) => setFrom(event.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="cover-until">Until</Label>
              <Input id="cover-until" type="datetime-local" value={until} onChange={(event) => setUntil(event.target.value)} />
            </div>
          </div>
          <DialogFooter className="sm:items-center">
            {blocker && <p id="cover-blocker" className="text-xs text-muted-foreground sm:mr-auto">{blocker}</p>}
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>Cancel</Button>
            <Button type="submit" disabled={pending || Boolean(blocker)} aria-describedby={blocker ? "cover-blocker" : undefined}>{pending && <Loader2 className="h-4 w-4 animate-spin" />}Add cover</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
