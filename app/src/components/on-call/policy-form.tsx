"use client";

import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronsUpDown, Loader2, Plus, Send, X } from "lucide-react";

import { InlineErrorState } from "@/components/shared/list-states";
import { useSreServicePicker } from "@/hooks/use-sre-service-picker";
import { nextPersonText, testPageText } from "@/components/on-call/format";
import { TARGET_LOOK } from "@/components/on-call/policy-steps";
import { useDiscardDialog } from "@/components/on-call/use-discard-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FormSheet, FormSheetBody, FormSheetContent, FormSheetDescription, FormSheetFooter, FormSheetForm, FormSheetHeader, FormSheetTitle } from "@/components/ui/form-sheet";
import { InfoPopover } from "@/components/ui/info-popover";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useNotificationProviders } from "@/hooks/use-alerts";
import { useCallSetup, useOnCallPeople, useOnCallSave, useSchedules, type Person, type Policy } from "@/hooks/use-on-call";
import { useProjectContext } from "@/hooks/use-project-context";
import { useSession } from "@/utils/auth-client";
import { personName } from "@/components/on-call/format";
import { ONE_PERSON_ROUNDS } from "@/lib/on-call/rotation";
import { isPagingWebhook } from "@/lib/sre/paging-webhook";
import { cn } from "@/lib/utils";

const MAX_STEPS = 5;
function TargetIcon({ type }: { type: Policy["steps"][number]["targetType"] }) {
  const { icon: Icon, tone } = TARGET_LOOK[type];
  return <Icon aria-hidden className={cn("size-4", tone)} />;
}
/** `target` is "type:id"; "next:id" pages the next person in turn of that schedule. */
type StepRow = { key: number; target: string; wait: string };
const targetValue = (step: Policy["steps"][number]) => `${step.next ? "next" : step.targetType}:${step.targetId}`;
const nextLabel = (scheduleName: string) => { const text = nextPersonText(scheduleName); return text[0]!.toUpperCase() + text.slice(1); };

const REPEATS = ["Do not repeat", "Repeat all steps once", "Repeat all steps 2 times", "Repeat all steps 3 times", "Repeat all steps 4 times", "Repeat all steps 5 times"];
const ASK_AGAIN = [["off", "Off"], ["30", "30 minutes"], ["60", "1 hour"], ["120", "2 hours"], ["240", "4 hours"]] as const;
const validWait = (wait: string) => /^\d+$/.test(wait) && Number(wait) >= 1 && Number(wait) <= 1440;

/**
 * Creates a policy, or edits the one given. A step stores the wait after it; the form reads better with the wait
 * before the next one, so row 2 edits the wait of step 1, and the last step's wait sits in the closing line.
 */
export function PolicyForm({ policy, policies, onClose }: { policy?: Policy; policies: Policy[]; onClose: () => void }) {
  const { projectId } = useProjectContext();
  const schedules = useSchedules();
  const people = useOnCallPeople();
  const channels = useNotificationProviders();
  const calls = useCallSetup().data?.calls;
  const currentUserId = useSession().data?.user?.id;
  const services = useSreServicePicker();
  const { save, pending } = useOnCallSave();

  const nextKey = useRef(policy?.steps.length ?? 1);
  const [name, setName] = useState(policy?.name ?? "");
  const [steps, setSteps] = useState<StepRow[]>(() => policy?.steps.map((step, key) => ({ key, target: targetValue(step), wait: String(step.waitMinutes) })) ?? [{ key: 0, target: "", wait: "5" }]);
  const [repeatCount, setRepeatCount] = useState(String(policy?.repeatCount ?? 1));
  const [askAgain, setAskAgain] = useState(String(policy ? policy.askAgainMinutes ?? "off" : 60));
  const [callUnanswered, setCallUnanswered] = useState(policy?.callUnanswered ?? false);
  const [wholeProject, setWholeProject] = useState(policy?.wholeProject ?? policies.every((other) => !other.wholeProject));
  const [serviceIds, setServiceIds] = useState<string[]>(policy?.services.map((service) => service.id) ?? []);
  const update = (index: number, change: Partial<StepRow>) => setSteps((list) => list.map((step, i) => (i === index ? { ...step, ...change } : step)));

  // The wait shown on each row that stays is kept: the step before takes over the wait of the removed one.
  const remove = (index: number) => setSteps((list) => list.map((step, i) => (i === index - 1 ? { ...step, wait: list[index]!.wait } : step)).filter((_, i) => i !== index));

  const groups = ([
    { type: "schedule", label: "Schedules", items: schedules.data?.schedules ?? [] },
    { type: "user", label: "People", items: (people.data?.people ?? []).filter((person) => person.inProject) },
    { type: "channel", label: "Channels", items: (channels.providers ?? []).filter((channel) => channel.isEnabled !== false && !isPagingWebhook(channel.type, { ...channel.config })) },
  ] as const).map((group) => ({ ...group, items: group.items.map((item) => ({ value: `${group.type}:${item.id}`, name: item.name })) })).filter((group) => group.items.length > 0);
  const nextItems = (schedules.data?.schedules ?? []).map((schedule) => ({ value: `next:${schedule.id}`, name: nextLabel(schedule.name) }));
  /** Next in turn means something only once the same schedule was paged. */
  const pagedBefore = (index: number, target: string) => steps.slice(0, index).some((step) => step.target === target.replace("next:", "schedule:"));
  const known = new Set([...nextItems, ...groups.flatMap((group) => group.items)].map((item) => item.value));
  const targetsRead = Boolean(schedules.data && people.data && !channels.isLoading && !channels.error);
  const targetsFailed = Boolean((!schedules.data && schedules.error) || (!people.data && people.error) || channels.error);
  const retryTargets = () => {
    void schedules.refetch();
    void people.refetch();
    void channels.refetch();
  };
  // A target that is gone or switched off still shows by name, so it can be seen and replaced.
  const missing = (policy?.steps ?? []).map((step) => ({ value: targetValue(step), name: step.next ? nextLabel(step.targetName ?? "a removed schedule") : step.targetName ?? "Removed" })).filter((step, index, all) => !known.has(step.value) && all.findIndex((other) => other.value === step.value) === index);

  const serviceItems = (services.data?.services ?? []).filter((service) => service.status === "active" || serviceIds.includes(service.id));
  const usedFor = [...(wholeProject ? ["Whole project"] : []), ...serviceIds.map((id) => serviceItems.find((service) => service.id === id)?.name ?? policy?.services.find((service) => service.id === id)?.name ?? "Service")];
  // Only one policy can be used for the project or for a service: say what this one takes over from.
  const replaced = policies.filter((other) => other.id !== policy?.id).flatMap((other) => [
    ...(wholeProject && other.wholeProject ? [`“${other.name}” for the whole project`] : []),
    ...other.services.filter((service) => serviceIds.includes(service.id)).map((service) => `“${other.name}” for ${service.name}`),
  ]);

  const paged = new Map(steps.flatMap(({ target }) => {
    const [type, id] = target.split(":");
    return type === "user" ? (people.data?.people ?? []).filter((person) => person.id === id) : type === "schedule" ? (schedules.data?.schedules.filter((schedule) => schedule.id === id).flatMap((schedule) => [...schedule.members, ...schedule.covers.map((cover) => cover.person)]) ?? []) : [];
  }).map((person) => [person.id, person]));
  const notCalled = [...paged.values()].filter((person) => calls?.noNumber.includes(person.id)).map((person) => personName(person, currentUserId)!);

  const values = {
    name: name.trim(),
    steps: steps.map(({ target, wait }) => {
      const [type, targetId] = target.split(":");
      return { targetType: type === "next" ? "schedule" : type, targetId, waitMinutes: Number(wait), ...(type === "next" ? { next: true } : {}) };
    }),
    repeatCount: Number(repeatCount), askAgainMinutes: askAgain === "off" ? null : Number(askAgain), callUnanswered, wholeProject, serviceIds,
  };
  const [initial] = useState(() => JSON.stringify(values));
  const changed = JSON.stringify(values) !== initial;
  const { close, dialog } = useDiscardDialog(changed, "This policy", onClose);
  const blocker = !values.name ? "Add a name." : steps.some((step) => !step.target) ? "Pick who each step pages." : steps.some((step, index) => step.target.startsWith("next:") && !pagedBefore(index, step.target)) ? "Page the schedule itself before the next person in it." : steps.some((step) => !validWait(step.wait)) ? "Waits must be 1 to 1440 minutes." : null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (blocker || pending) return;
    // An edit sends only what changed: resending the rest could take a service back that moved to another policy meanwhile.
    const before: Record<string, unknown> = policy ? JSON.parse(initial) : {};
    const edits = Object.fromEntries(Object.entries(values).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])));
    if (policy && !changed) return onClose();
    if (await save(policy ? "PATCH" : "POST", policy ? `/api/on-call/policies/${policy.id}` : "/api/on-call/policies", edits, { success: policy ? "Policy saved" : "Policy created. Send a test page to check it." })) onClose();
  };
  const test = () => save<{ people: Person[] }>("POST", `/api/on-call/policies/${policy!.id}/test`, undefined, { success: testPageText });

  const waitInput = (index: number, label: string) => (
    <Input type="number" inputMode="numeric" min={1} max={1440} className="h-8 w-16" aria-label={label} value={steps[index]!.wait} onChange={(event) => update(index, { wait: event.target.value })} />
  );

  return (
    <FormSheet open onOpenChange={(open) => !open && !pending && close()}>
      <FormSheetContent>
        <FormSheetHeader>
          <FormSheetTitle>{policy ? "Edit escalation policy" : "New escalation policy"}</FormSheetTitle>
          <FormSheetDescription>Steps run in order until someone acknowledges the incident.</FormSheetDescription>
        </FormSheetHeader>
        <FormSheetForm onSubmit={submit}>
          <FormSheetBody className="space-y-5">
            <div className="space-y-2">
              <Label htmlFor="ep-name">Name</Label>
              <Input id="ep-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Production" maxLength={100} />
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <h3 className="text-sm font-medium">Steps</h3>
                <InfoPopover
                  label="About steps"
                  title="Steps"
                  bullets={[
                    "Step 1 is paged at once.",
                    "The next step is paged only if nobody acknowledges in the time you set.",
                    "If a step reaches nobody, the next one is paged right away.",
                    "Next person in a schedule: whoever has the next turn and was not paged yet. With nobody left, the steps do not repeat and the project admins are paged, unless only one person can be paged at all.",
                    "Acknowledging or resolving the incident, or lowering its severity, stops all paging.",
                  ]}
                />
              </div>
              <ol className="divide-y rounded-md border">
                {steps.map((step, index) => (
                  <li key={step.key} className="flex flex-wrap items-center gap-2 p-3 text-sm">
                    <span className="w-4 shrink-0 tabular-nums text-muted-foreground">{index + 1}</span>
                    {index === 0 ? <span className="whitespace-nowrap sm:w-44">At once, page</span> : <span className="flex items-center gap-2 whitespace-nowrap sm:w-44">After {waitInput(index - 1, `Minutes before step ${index + 1}`)} min, page</span>}
                    <div className="flex min-w-0 flex-1 basis-52 items-center gap-2">
                    <Select value={step.target} onValueChange={(target) => update(index, { target })}>
                      <SelectTrigger aria-label={`Who step ${index + 1} pages`} className="h-8 min-w-0 flex-1"><SelectValue placeholder="Pick who to page" /></SelectTrigger>
                      <SelectContent>
                        {missing.some((item) => item.value === step.target) && <SelectGroup>{targetsRead && <SelectLabel>Not available any more</SelectLabel>}{missing.filter((item) => item.value === step.target).map((item) => <SelectItem key={item.value} value={item.value}>{item.name}</SelectItem>)}</SelectGroup>}
                        {nextItems.some((item) => item.value === step.target || pagedBefore(index, item.value)) && (
                          <SelectGroup>
                            <SelectLabel>Next in turn</SelectLabel>
                            {nextItems.filter((item) => item.value === step.target || pagedBefore(index, item.value)).map((item) => <SelectItem key={item.value} value={item.value}><TargetIcon type="schedule" />{item.name}</SelectItem>)}
                          </SelectGroup>
                        )}
                        {groups.map((group) => (
                          <SelectGroup key={group.type}>
                            <SelectLabel>{group.label}</SelectLabel>
                            {group.items.map((item) => <SelectItem key={item.value} value={item.value}><TargetIcon type={group.type} />{item.name}</SelectItem>)}
                          </SelectGroup>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button type="button" variant="ghost" size="icon" className="h-8 w-8" aria-label={`Remove step ${index + 1}`} disabled={steps.length === 1} onClick={() => remove(index)}><X className="h-4 w-4" /></Button>
                    </div>
                  </li>
                ))}
                <li className="flex flex-wrap items-center gap-2 p-3 text-sm">
                  <span className="flex items-center gap-2">After {waitInput(steps.length - 1, "Minutes after the last step")} min more</span>
                  <Select value={repeatCount} onValueChange={setRepeatCount}>
                    <SelectTrigger aria-label="Repeat all steps" className="h-8 w-52"><SelectValue /></SelectTrigger>
                    <SelectContent>{REPEATS.map((label, count) => <SelectItem key={label} value={String(count)}>{label}</SelectItem>)}</SelectContent>
                  </Select>
                  <span>then page the project admins.</span>
                </li>
              </ol>
              {steps.some((step) => step.target.startsWith("next:")) && <p className="text-xs text-muted-foreground">If only one person can be paged in the schedules that page a next person, all steps repeat until someone acknowledges, up to {ONE_PERSON_ROUNDS} times. The project admins are told after the first round and at the end.</p>}
              {targetsFailed && <InlineErrorState message="Some people, schedules or channels could not be loaded." onRetry={retryTargets} />}
              <Button type="button" variant="outline" size="sm" disabled={steps.length >= MAX_STEPS} onClick={() => { const key = nextKey.current++; setSteps((list) => [...list, { key, target: "", wait: "5" }]); }}><Plus className="h-4 w-4" />Step</Button>
              {steps.length >= MAX_STEPS && <span className="ml-2 text-xs text-muted-foreground">A policy has at most {MAX_STEPS} steps.</span>}
            </div>

            {calls && (
              <div className="space-y-2 rounded-md border p-3">
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-1">
                    <Label htmlFor="ep-calls">Call people who don&apos;t answer</Label>
                    <p id="ep-calls-hint" className="text-xs text-muted-foreground">
                      {calls.included ? "For SEV1 and SEV2. Two minutes after a page, whoever has not acknowledged gets a phone call and can press 1 to acknowledge." : "Phone calls are not included in your plan. Upgrade to Pro to use them."}
                    </p>
                  </div>
                  <Switch id="ep-calls" aria-describedby="ep-calls-hint" checked={callUnanswered} disabled={!calls.included && !callUnanswered} onCheckedChange={setCallUnanswered} />
                </div>
                {callUnanswered && calls.included && notCalled.length > 0 && (
                  <Alert variant="warning"><AlertDescription>{`Not called, because they have no verified number: ${notCalled.join(", ")}. Each person adds their own under Notifications, My phones.`}</AlertDescription></Alert>
                )}
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="ep-ask">Ask again if it&apos;s still open</Label>
              <Select value={askAgain} onValueChange={setAskAgain}>
                <SelectTrigger id="ep-ask" aria-describedby="ep-ask-help" className="w-52"><SelectValue /></SelectTrigger>
                <SelectContent>{ASK_AGAIN.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
              </Select>
              <p id="ep-ask-help" className="text-xs text-muted-foreground">{askAgain === "off" ? "Once someone acknowledges an incident, nobody is paged for it again." : "Whoever acknowledged is asked if they are still working on it. Without an answer, paging starts again from step 1."}</p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="ep-used">Used for</Label>
              <Popover>
                <PopoverTrigger asChild>
                  <Button id="ep-used" type="button" variant="outline" className="w-full justify-between font-normal"><span className="truncate">{usedFor.join(", ") || "Nothing yet"}</span><ChevronsUpDown className="h-4 w-4 opacity-50" /></Button>
                </PopoverTrigger>
                <PopoverContent className="max-h-72 w-[var(--radix-popover-trigger-width)] space-y-1 overflow-y-auto p-2" align="start">
                  <label className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent"><Checkbox checked={wholeProject} onCheckedChange={(on) => setWholeProject(on === true)} />Whole project</label>
                  {services.error && !services.data && <div className="px-2 py-1.5"><InlineErrorState message="Services could not be loaded." onRetry={() => void services.refetch()} /></div>}
                  {serviceItems.map((service) => (
                    <label key={service.id} className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent">
                      <Checkbox checked={serviceIds.includes(service.id)} onCheckedChange={(on) => setServiceIds((ids) => (on === true ? [...ids, service.id] : ids.filter((id) => id !== service.id)))} />
                      <span className="truncate">{service.name}</span>
                    </label>
                  ))}
                </PopoverContent>
              </Popover>
              <p className="text-xs text-muted-foreground">A service&apos;s own policy is used before the project&apos;s. Only incidents that open after this are paged.</p>
              {replaced.length > 0 && <p role="status" className="text-xs font-medium">Replaces {replaced.join(" and ")}.</p>}
            </div>

            {policy && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
                <p className="min-w-0 flex-1 basis-56 text-sm text-muted-foreground">{changed ? "Save your changes to test them." : "Everyone this policy would page right now gets a test email. Phones signed in to the Supercheck app ring like a real page." + (callUnanswered && calls?.included ? " People with a verified number are called too." : "")}</p>
                <Button type="button" variant="outline" size="sm" disabled={pending || changed} onClick={() => void test()}><Send className="h-4 w-4" />Send test page</Button>
              </div>
            )}
          </FormSheetBody>
          <FormSheetFooter>
            {blocker && <p id="ep-blocker" className="mr-auto text-xs text-muted-foreground">{blocker}</p>}
            <Button type="button" variant="outline" onClick={close} disabled={pending}>Cancel</Button>
            <Button type="submit" disabled={pending || Boolean(blocker)} aria-describedby={blocker ? "ep-blocker" : undefined}>{pending && <Loader2 className="h-4 w-4 animate-spin" />}{policy ? "Save changes" : "Create policy"}</Button>
          </FormSheetFooter>
        </FormSheetForm>
        {dialog}
      </FormSheetContent>
    </FormSheet>
  );
}
