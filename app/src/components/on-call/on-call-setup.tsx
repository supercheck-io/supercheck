"use client";

import { useState } from "react";
import Link from "next/link";
import { CalendarClock, Check, Hand, ListOrdered, Loader2, Mail, PhoneCall, Send } from "lucide-react";

import { formatDuration } from "@/components/maintenance/format";
import { emailOnlyText, personName, shiftTime, testPageText, weekdayOptions } from "@/components/on-call/format";
import { PeopleOrder } from "@/components/on-call/people-order";
import { PageOrder } from "@/components/on-call/policy-steps";
import { ScheduleCalendar } from "@/components/on-call/schedule-calendar";
import { useDiscardDialog } from "@/components/on-call/use-discard-dialog";
import { localTimeZone } from "@/components/shared/time-zone-picker";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FormSheet, FormSheetBody, FormSheetContent, FormSheetDescription, FormSheetFooter, FormSheetForm, FormSheetHeader, FormSheetTitle } from "@/components/ui/form-sheet";
import { IconChip } from "@/components/ui/icon-chip";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TableBadge } from "@/components/ui/table-badge";
import { useAppConfig } from "@/hooks/use-app-config";
import { useOnCallPeople, useOnCallSave, type Person, type Policy, type Schedule } from "@/hooks/use-on-call";
import { anchorFor, ONE_PERSON_ROUNDS, shiftsBetween } from "@/lib/on-call/rotation";
import { useSession } from "@/utils/auth-client";

const ADVANCED = "/on-call?tab=schedules";
const DAY = 86_400_000;
const WORDS = [
  { icon: CalendarClock, tone: "respond", title: "You take turns", text: "For example, each person has one week. This is a schedule." },
  { icon: ListOrdered, tone: "blue", title: "There is always a next person", text: "If nobody answers in time, someone else is paged. This is an escalation policy." },
  { icon: Hand, tone: "teal", title: "One tap says “I have it”", text: "This is called acknowledging. The paging stops." },
] as const;

/** What on-call is, for a project that has none yet, and the short form that sets it up. */
export function OnCallIntro({ canSetUp, paging, projectName, onSaved }: { canSetUp: boolean; paging: boolean; projectName: string; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby="oc-intro" className="mx-auto max-w-2xl space-y-6 py-2 sm:py-8">
      <div className="space-y-2">
        <h2 id="oc-intro" className="text-xl font-semibold">One person is woken. Everyone else sleeps.</h2>
        <p className="text-sm text-muted-foreground">When something important breaks, Supercheck pages the person on call. To page someone means to alert them until they answer.</p>
      </div>
      <ul className="divide-y rounded-lg border">
        {WORDS.map(({ icon, tone, title, text }) => (
          <li key={title} className="flex gap-3 p-4">
            <IconChip icon={icon} tone={tone} size="md" className="mt-0.5" />
            <div className="min-w-0 text-sm"><p className="font-medium">{title}</p><p className="text-muted-foreground">{text}</p></div>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        {paging && canSetUp && <Button type="button" onClick={() => setOpen(true)}>Set up on-call</Button>}
        {paging && !canSetUp && <p className="text-sm font-medium">An organization owner or admin can set up on-call.</p>}
        <Button asChild variant="link" className="h-auto p-0"><Link href={ADVANCED}>Advanced settings</Link></Button>
      </div>
      {open && <SetupForm projectName={projectName} onClose={() => setOpen(false)} onSaved={onSaved} />}
    </section>
  );
}

function SetupForm({ projectName, onClose, onSaved }: { projectName: string; onClose: () => void; onSaved: () => void }) {
  const currentUserId = useSession().data?.user?.id;
  const people = useOnCallPeople();
  const { save, pending } = useOnCallSave();
  const [rotation, setRotation] = useState<Schedule["rotation"]>("weekly");
  const [weekday, setWeekday] = useState("1");
  const [time, setTime] = useState("09:00");
  const [wait, setWait] = useState("5");
  const [picked, setPicked] = useState<Person[] | null>(null);
  const [timezone] = useState(localTimeZone);
  const [now] = useState(() => new Date());

  const candidates = (people.data?.people ?? []).filter((person) => person.inProject);
  const members = picked ?? candidates.filter((person) => person.id === currentUserId);
  const values = { rotation, handoffTime: time, handoffWeekday: rotation === "weekly" ? Number(weekday) : null, timezone, memberIds: members.map((member) => member.id), waitMinutes: Number(wait) };
  const edited = picked !== null || rotation !== "weekly" || weekday !== "1" || time !== "09:00" || wait !== "5";
  const { close, dialog } = useDiscardDialog(edited, "On-call", onClose);
  const validWait = /^\d+$/.test(wait) && values.waitMinutes >= 1 && values.waitMinutes <= 1440;
  const blocker = members.length === 0 ? "Add at least one person." : !time ? "Pick the time the turn changes." : !validWait ? "The wait must be 1 to 1440 minutes." : null;

  // The same maths the server uses, so the form says what will really happen.
  const shifts = members.length && time
    ? shiftsBetween({ ...values, anchorDate: anchorFor(values, null, now), overrides: [] }, now, new Date(now.getTime() + members.length * (rotation === "weekly" ? 7 : 1) * DAY))
    : [];
  const turn = (index: number) => {
    const shift = shifts[index];
    if (!shift) return undefined;
    if (members.length === 1) return "Every turn, until you add someone";
    if (index === 0) return `First turn, until ${shiftTime(shift.endsAt.toISOString(), now.getTime())}`;
    return `${index === 1 ? "Next turn, from" : "From"} ${shiftTime(shift.startsAt.toISOString(), now.getTime())}`;
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (blocker || pending) return;
    // Stays open until the page has the new schedule and shows the test step instead.
    if (await save("POST", "/api/on-call/setup", values, { success: "On-call is set up" })) onSaved();
  };
  const waitText = formatDuration(values.waitMinutes);

  return (
    <FormSheet open onOpenChange={(open) => !open && !pending && close()}>
      <FormSheetContent>
        <FormSheetHeader>
          <FormSheetTitle>Who should we wake?</FormSheetTitle>
          <FormSheetDescription>For serious incidents in {projectName}. You can change all of this later.</FormSheetDescription>
        </FormSheetHeader>
        <FormSheetForm onSubmit={submit}>
          <FormSheetBody className="space-y-6">
            <div className="space-y-2">
              <Label htmlFor="os-add-person">1. People who take turns</Label>
              <PeopleOrder id="os-add-person" members={members} onChange={setPicked} people={people} candidates={candidates} currentUserId={currentUserId} detail={turn} />
              <p className="text-xs text-muted-foreground">Someone is missing? Viewers cannot be on call, and people you invited can be added once they accept.</p>
            </div>
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium leading-none">2. When the turn changes</legend>
              <div className={`grid gap-3 ${rotation === "weekly" ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
                <Select value={rotation} onValueChange={(value) => setRotation(value as Schedule["rotation"])}>
                  <SelectTrigger aria-label="How often the turn changes" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="weekly">Every week</SelectItem><SelectItem value="daily">Every day</SelectItem></SelectContent>
                </Select>
                {rotation === "weekly" && (
                  <Select value={weekday} onValueChange={setWeekday}>
                    <SelectTrigger aria-label="Weekday the turn changes" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{weekdayOptions.map((day) => <SelectItem key={day.value} value={day.value}>{day.label}</SelectItem>)}</SelectContent>
                  </Select>
                )}
                <Input type="time" aria-label="Time the turn changes" value={time} onChange={(event) => setTime(event.target.value)} />
              </div>
              <p className="text-xs text-muted-foreground">In your time zone, {timezone}.</p>
            </fieldset>
            <div className="space-y-2">
              <Label htmlFor="os-wait">3. If nobody answers in</Label>
              <div className="flex items-center gap-2 text-sm">
                <Input id="os-wait" type="number" inputMode="numeric" min={1} max={1440} className="w-20 shrink-0" value={wait} onChange={(event) => setWait(event.target.value)} />
                <span>minutes, {members.length === 1 ? `page ${members[0]!.id === currentUserId ? "you" : "them"} again.` : "also page the next person in turn."}</span>
              </div>
            </div>
            {!blocker && (
              <Alert variant="info" role="status">
                <PhoneCall className="h-4 w-4" />
                <AlertTitle className="leading-snug">If {projectName} breaks now</AlertTitle>
                <AlertDescription>
                  {personName(members[0], currentUserId)} {members[0]!.id === currentUserId ? "are" : "is"} paged at once{members[1]
                    ? `. If nobody answers in ${waitText}, ${members[1].id === currentUserId ? "you are" : `${members[1].name} is`} paged too. After ${waitText} more, every project admin is paged.`
                    : `, then again every ${waitText} until someone acknowledges, up to ${ONE_PERSON_ROUNDS} pages. After the first ${waitText}, the other project admins are told too. Add a second person to have a backup.`}
                </AlertDescription>
              </Alert>
            )}
            <p className="text-sm text-muted-foreground">Need more? <Link href={ADVANCED} className="font-medium text-foreground underline underline-offset-4">Advanced settings</Link></p>
          </FormSheetBody>
          <FormSheetFooter>
            {blocker && <p id="os-blocker" className="mr-auto text-xs text-muted-foreground">{blocker}</p>}
            <Button type="button" variant="outline" onClick={close} disabled={pending}>Cancel</Button>
            <Button type="submit" disabled={pending || Boolean(blocker)} aria-describedby={blocker ? "os-blocker" : undefined}>{pending && <Loader2 className="h-4 w-4 animate-spin" />}Save and test</Button>
          </FormSheetFooter>
        </FormSheetForm>
        {dialog}
      </FormSheetContent>
    </FormSheet>
  );
}

/** The project's policy and its schedule, while the policy is still as the short form makes it. */
export function setupPolicy(policies: Policy[], schedules: Schedule[]): { policy: Policy; schedule: Schedule } | null {
  const policy = policies.find((candidate) => candidate.wholeProject);
  const [first, second, ...more] = policy?.steps ?? [];
  const schedule = first?.targetType === "schedule" && second?.next && second.targetId === first.targetId && second.waitMinutes === first.waitMinutes && policy?.repeatCount === 0 && !more.length ? schedules.find(({ id }) => id === first.targetId) : undefined;
  return policy && schedule ? { policy, schedule } : null;
}

const listNames = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);

/** The last step of the short form: a test page, then who is on call from now on. */
export function OnCallTest({ policy, schedule, projectName }: { policy: Policy; schedule: Schedule; projectName: string }) {
  const currentUserId = useSession().data?.user?.id;
  const { isMobileAppEnabled } = useAppConfig();
  const { save, pending } = useOnCallSave();
  const [sent, setSent] = useState(false);
  const now = schedule.onCallNow;
  const next = schedule.next && schedule.next.person.id !== now?.person.id ? schedule.next : null;
  const you = now?.person.id === currentUserId;
  const onlyEmail = now && schedule.noPhone.some((person) => person.id === now.person.id);
  const wait = formatDuration(policy.steps[0]!.waitMinutes);
  // As paging counts them: without people who lost access, with whoever covers now.
  const reachable = new Set([...schedule.members.filter(({ id }) => !schedule.unavailable.some((person) => person.id === id)), ...(now ? [now.person] : [])].map(({ id }) => id));

  if (sent) {
    return (
      <section aria-labelledby="oc-ready" className="space-y-6">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2"><h2 id="oc-ready" className="text-xl font-semibold">{!now ? "Nobody is on call now" : you ? "You are on call" : `${now.person.name} is on call`}</h2><TableBadge tone="info">Test page on its way</TableBadge></div>
          {now && <p className="text-sm text-muted-foreground">{next ? `Until ${shiftTime(now.endsAt)}, then ${next.person.id === currentUserId ? "you" : next.person.name}.` : "Nobody else takes turns yet."} The test should arrive within a minute. If it does not, see the <Link href="/on-call?tab=log" className="font-medium text-foreground underline underline-offset-4">page log</Link>.</p>}
        </div>
        <div>
          <h3 className="mb-2 text-sm font-semibold">Who is paged, in order</h3>
          <div className="rounded-lg border px-4 py-3">
            <PageOrder
              label="Who is paged, in order"
              steps={[
                { type: "schedule", when: "At once", who: "Whoever is on call" },
                ...(reachable.size > 1
                  ? [{ type: "schedule" as const, when: `After ${wait}`, who: "The next person in turn" }, { type: "admins" as const, when: `After ${wait} more`, who: "Every project admin" }]
                  : [{ type: "repeat" as const, when: `Every ${wait}`, who: `The same person again, up to ${ONE_PERSON_ROUNDS} pages` }, { type: "admins" as const, when: `After ${wait}`, who: "The other project admins" }]),
              ]}
            />
          </div>
        </div>
        <ScheduleCalendar schedule={schedule} canCover={schedule.canCover} currentUserId={currentUserId} />
        <div className="flex flex-wrap gap-2"><Button asChild><Link href="/">Back to next steps</Link></Button><Button asChild variant="outline"><Link href={ADVANCED}>Open schedules</Link></Button></div>
      </section>
    );
  }

  const names = schedule.members.map((member) => personName(member, currentUserId)!);
  const done = [
    { title: "Schedule made", text: names.length > 1 ? `${listNames(names)} take turns, one ${schedule.rotation === "weekly" ? "week" : "day"} each.` : `${names[0] ?? "Nobody"} ${names[0] === "You" ? "are" : "is"} on call all the time.` },
    { title: "Escalation policy made", text: `Used for all of ${projectName}.` },
  ];
  return (
    <section aria-labelledby="oc-test" className="mx-auto max-w-2xl space-y-6 py-2 sm:py-8">
      <ul className="space-y-3">
        {done.map(({ title, text }) => (
          <li key={title} className="flex gap-3 text-sm">
            <Check className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
            <div className="min-w-0"><p className="font-medium">{title}</p><p className="text-muted-foreground">{text}</p></div>
          </li>
        ))}
      </ul>
      <div className="space-y-4 rounded-lg border p-4 sm:p-6">
        <div className="space-y-1">
          <h2 id="oc-test" className="text-xl font-semibold">Now make sure it reaches {you || !now ? "you" : now.person.name}</h2>
          <p className="text-sm text-muted-foreground">{now ? `This sends a page marked as a test to the person on call now: ${you ? "you" : now.person.name}. Nothing is broken, and there is nothing to acknowledge.` : "Nobody is on call now. Change the schedule first."}</p>
        </div>
        {onlyEmail && (
          <Alert variant="warning">
            <Mail className="h-4 w-4" />
            <AlertTitle className="leading-snug">Only email can reach {you ? "you" : now.person.name} so far</AlertTitle>
            <AlertDescription>An email may not wake {you ? "you" : "them"} at night. {emailOnlyText(isMobileAppEnabled)}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <Button type="button" disabled={pending || !now} onClick={async () => { if (await save<{ people: Person[] }>("POST", `/api/on-call/policies/${policy.id}/test`, undefined, { success: testPageText })) setSent(true); }}>
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}Send test page
          </Button>
          <Button asChild variant="link" className="h-auto p-0"><Link href={ADVANCED}>Advanced settings</Link></Button>
        </div>
      </div>
    </section>
  );
}
