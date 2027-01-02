import { sentence as format } from "./format";
import { notLiveLine, topLine, withFirstSteps, type OpenIncident, type Paging, type TopLine, type TopLineInput, type Words } from "./top-line";

const NOW = new Date(2026, 11, 2, 14, 41).getTime();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const ME = "me";
const PRIYA = { id: "priya", name: "Priya Nair" };
const counts = { up: 5, down: 0, planned: 0, paused: 0, pending: 0 };
const everything = { acknowledge: true, declare: true, createMonitor: true, runJobs: true };
const viewer = { acknowledge: false, declare: false, createMonitor: false, runJobs: false };

type Monitors = Extract<TopLineInput["monitors"], { data: unknown }>["data"];
const watched = (over: Partial<Monitors> = {}): TopLineInput["monitors"] => ({ data: { counts, stoppedSince: null, down: [], unchecked: [], planned: { names: [], until: null }, ...over } });
const incident = (over: Partial<OpenIncident> = {}, rest: { paging?: Paging | "failed"; cause?: string; monitors?: { up: number; total: number; down?: string[]; closesItself: boolean; alertsRecovered?: boolean } } = {}): TopLineInput["incident"] => ({
  data: {
    worst: { id: "i1", number: 1, title: "Checkout is failing", severity: "sev1", displayStatus: "triggered", serviceName: "Checkout", openedAt: at(-4), openingAt: at(-4), acknowledgedAt: null, assignee: null, ...over },
    paging: rest.paging === "failed" ? "failed" : rest.paging ? { data: rest.paging } : null, cause: rest.cause ?? null, monitors: { down: [], ...(rest.monitors ?? { up: 0, total: 2, closesItself: true }) },
  },
});
const base: TopLineInput = {
  userId: ME, project: { id: "p1", name: "Storefront" }, isCloud: true, can: everything, monitors: watched(), incident: { data: null },
  failedJobs: { data: [] }, jobResults: null, services: { data: [] }, openUpdates: { data: [] }, nobodyOnCall: null, waiting: { data: { here: [], elsewhere: false } },
};
// The reader's language decides between "PM", "pm" and the space before it.
const sentence = (words: Words, now: number) => format(words, now).replace(/\s([ap]m)/gi, (_, half: string) => ` ${half.toUpperCase()}`);
const say = (line: TopLine) => [line.tone, sentence(line.state, NOW), sentence(line.title, NOW), sentence(line.text, NOW)];
const actions = (line: TopLine) => line.actions.map((action) => action.type);
const paged = (who: { id: string | null; name: string }): Paging => ({ runId: "r1", status: "paging", now: { ...who, at: at(-4), sent: true, channel: who.id === null }, next: { name: "Sam Ortiz", at: at(1) } });
const down = { id: "m1", name: "Nightly backup", since: at(-300), opensIncidents: false };
const nobody = { scheduleId: "s1", canCover: true, nextAt: null };
const inPlannedWork = watched({ counts: { ...counts, up: 4, planned: 1 }, planned: { names: ["Website"], until: null } });
const noMonitors = watched({ counts: { ...counts, up: 0 } });
const job = { jobId: "j1", jobName: "Sign-in tests", runId: "r1", at: at(-22) };

describe("the sentence of each version of the page", () => {
  it.each<[string, Partial<TopLineInput>, string[], string[]]>([
    ["all clear", {}, ["success", "All clear", "Everything we watch is working", "No open incidents."], []],
    ["planned work", { monitors: watched({ counts: { ...counts, up: 4, planned: 1 }, planned: { names: ["Website"], until: at(79) } }) },
      ["planned", "Planned work", "Website is in planned work until 4:00 PM", "Everything else is working. Nobody is paged for this work."], ["open_maintenance"]],
    ["an incident that waits for me", { incident: incident({}, { paging: paged({ id: ME, name: "Me" }), cause: "A bad deploy." }) },
      ["failure", "SEV1, open for 4 minutes", "Checkout is failing", "You were paged. Nobody has acknowledged it yet."], ["acknowledge", "open_incident"]],
    ["I have it", { incident: incident({ acknowledgedAt: at(0), assignee: { id: ME, name: "Me" } }) },
      ["failure", "SEV1, open for 4 minutes", "Checkout is failing", "You are handling it. Nobody else is paged."], ["open_incident"]],
    ["somebody else has it", { incident: incident({ acknowledgedAt: at(0), assignee: PRIYA }) },
      ["failure", "SEV1, open for 4 minutes", "Checkout is failing", "Priya Nair is handling it."], ["open_incident"]],
    ["somebody else acknowledged mine", { incident: incident({ acknowledgedAt: at(0), assignee: { id: ME, name: "Me" }, acknowledgedBy: PRIYA }) },
      ["failure", "SEV1, open for 4 minutes", "Checkout is failing", "Priya Nair acknowledged it. It is assigned to you."], ["open_incident"]],
    ["I acknowledged one of somebody else", { incident: incident({ acknowledgedAt: at(0), assignee: PRIYA, acknowledgedBy: { id: ME, name: "Me" } }) },
      ["failure", "SEV1, open for 4 minutes", "Checkout is failing", "You acknowledged it. It is assigned to Priya Nair."], ["open_incident"]],
    ["watching the fix", { incident: incident({ displayStatus: "monitoring" }, { monitors: { up: 2, total: 2, closesItself: true } }) },
      ["warning", "Watching the fix", "Checkout is working again", "Both monitors are up. The incident closes when it stays that way."], ["open_incident"]],
    ["acknowledged and its monitor is up again", { incident: incident({ acknowledgedAt: at(0), assignee: PRIYA }, { monitors: { up: 1, total: 1, closesItself: false, alertsRecovered: true } }) },
      ["warning", "Recovered", "Checkout is working again", "Its monitor is up again. Resolve the incident when you are sure."], ["open_incident"]],
    ["down without an incident while an acknowledged one has recovered", { monitors: watched({ counts: { ...counts, down: 1 }, down: [down] }), incident: incident({ acknowledgedAt: at(0), assignee: PRIYA }, { monitors: { up: 2, total: 2, closesItself: false, alertsRecovered: true } }) },
      ["failure", "Down for 5 hours", "Nightly backup is down", "No incident is open. This monitor is set not to open one."], ["declare", "open_monitor"]],
    ["acknowledged, its monitor is up, but no alert of it has recovered", { incident: incident({ acknowledgedAt: at(0), assignee: PRIYA }, { monitors: { up: 1, total: 1, closesItself: false } }) },
      ["failure", "SEV1, open for 4 minutes", "Checkout is failing", "Priya Nair is handling it."], ["open_incident"]],
    ["the fix did not hold", { incident: incident({ displayStatus: "monitoring", acknowledgedAt: at(0), assignee: PRIYA }, { monitors: { up: 1, total: 2, down: ["Checkout API"], closesItself: false } }) },
      ["failure", "SEV1, open for 4 minutes", "Checkout API is down again", "Priya Nair is handling it."], ["open_incident"]],
    ["the fix did not hold for two monitors, and nobody has it", { incident: incident({ displayStatus: "monitoring" }, { monitors: { up: 0, total: 2, down: ["Checkout API", "Cart"], closesItself: false } }) },
      ["failure", "SEV1, open for 4 minutes", "2 monitors are down again", "Nobody has acknowledged it yet."], ["acknowledge", "open_incident"]],
    ["down without an incident while another incident is only watched", { monitors: watched({ counts: { ...counts, down: 1 }, down: [down] }), incident: incident({ displayStatus: "monitoring" }, { monitors: { up: 2, total: 2, closesItself: true } }) },
      ["failure", "Down for 5 hours", "Nightly backup is down", "No incident is open. This monitor is set not to open one."], ["declare", "open_monitor"]],
    ["a failed job only", { failedJobs: { data: [job] } },
      ["warning", "1 thing to look at", "Everything is up, but Sign-in tests failed", "The last run failed 22 minutes ago. Everything we watch is working."], ["open_run", "run_again"]],
    ["down without an incident", { monitors: watched({ counts: { ...counts, down: 1 }, down: [down] }) },
      ["failure", "Down for 5 hours", "Nightly backup is down", "No incident is open. This monitor is set not to open one."], ["declare", "open_monitor"]],
    ["a service fails on an alert", { services: { data: [{ id: "v1", name: "Checkout", state: "failing" }] } },
      ["failure", "Failing", "Checkout is failing", "No incident is open for it. Open the service to see why."], ["open_service"]],
    ["a service is degraded", { services: { data: [{ id: "v1", name: "Checkout", state: "degraded" }] } },
      ["warning", "Degraded", "Checkout is degraded", "No incident is open for it. Open the service to see why."], ["open_service"]],
    ["several services are not well", { services: { data: [{ id: "v1", name: "Checkout", state: "failing" }, { id: "v2", name: "Search", state: "degraded" }] } },
      ["failure", "Failing", "2 services are failing or degraded", "No incident is open for them. Open a service to see why."], ["open_services"]],
    ["an update is still open", { openUpdates: { data: [{ id: "sp1", name: "Acme status" }] } },
      ["warning", "1 thing to look at", "Everything is up, but Acme status still shows a problem", "Close the update there when it is over."], ["open_status_page"]],
    ["updates are open on two pages", { openUpdates: { data: [{ id: "sp1", name: "Acme status" }, { id: "sp2", name: "Docs" }] } },
      ["warning", "2 things to look at", "Everything is up, but 2 status pages still show a problem", "Close the updates there when it is over."], ["open_status_pages"]],
    ["services and status pages could not be loaded", { services: "failed", openUpdates: "failed", waiting: "failed" }, ["neutral", "No problem found so far", "No monitor is down", "Services, status pages and on-call could not be loaded. We keep trying."], []],
    ["nothing watched", { monitors: watched({ counts: { ...counts, up: 0 } }) },
      ["neutral", "Nothing is watched yet", "Add the first thing to watch", "A website, an API or a nightly script. The first result takes a few seconds."], ["add_website", "add_other"]],
    ["every monitor is paused", { monitors: watched({ counts: { ...counts, up: 0, paused: 3 } }) },
      ["neutral", "Paused", "All monitors are paused", "Resume one to see if it works."], ["open_monitors"]],
    ["jobs only, all fine", { monitors: noMonitors, jobResults: { data: { total: 6, passed: 6 } } },
      ["success", "All clear", "All 6 jobs passed their last run", "This project has no monitors."], []],
    ["one job only", { monitors: noMonitors, jobResults: { data: { total: 1, passed: 1 } } },
      ["success", "All clear", "Your job passed its last run", "This project has no monitors."], []],
    ["jobs only, some without a result", { monitors: noMonitors, jobResults: { data: { total: 6, passed: 4 } } },
      ["neutral", "No problem found so far", "4 of 6 jobs passed their last run", "The others have no recent result. This project has no monitors."], []],
    ["jobs only, none has run", { monitors: noMonitors, jobResults: { data: { total: 2, passed: 0 } } },
      ["neutral", "No problem found so far", "No job has a recent result", "This project has no monitors."], []],
    ["jobs only, and how they did could not be read", { monitors: noMonitors, jobResults: "failed" },
      ["neutral", "No problem found so far", "No monitor is down", "Jobs could not be loaded. We keep trying."], []],
    ["no monitors and a failed job", { monitors: noMonitors, jobResults: { data: { total: 2, passed: 1 } }, failedJobs: { data: [job] } },
      ["warning", "1 thing to look at", "Sign-in tests failed", "The last run failed 22 minutes ago."], ["open_run", "run_again"]],
    ["no monitors and nobody on call", { monitors: noMonitors, nobodyOnCall: nobody },
      ["warning", "1 thing to look at", "Nobody is on call", "No turn is planned in the next 30 days."], ["add_cover", "open_schedule"]],
    ["every monitor is paused and a job failed", { monitors: watched({ counts: { ...counts, up: 0, paused: 3 } }), failedJobs: { data: [job] } },
      ["warning", "1 thing to look at", "Sign-in tests failed", "The last run failed 22 minutes ago."], ["open_run", "run_again"]],
    ["planned work and a failed job", { monitors: inPlannedWork, failedJobs: { data: [job] } },
      ["warning", "1 thing to look at", "Sign-in tests failed", "The last run failed 22 minutes ago."], ["open_run", "run_again"]],
    ["planned work and nobody on call", { monitors: inPlannedWork, nobodyOnCall: nobody },
      ["warning", "1 thing to look at", "Nobody is on call", "No turn is planned in the next 30 days."], ["add_cover", "open_schedule"]],
    ["a viewer sees an incident", { can: viewer, incident: incident({}, { paging: paged(PRIYA) }) },
      ["failure", "SEV1, open for 4 minutes", "Checkout is failing", "Priya Nair was paged. Nobody has acknowledged it yet."], ["open_incident"]],
    ["nobody on shift", { nobodyOnCall: { scheduleId: "s1", canCover: true, nextAt: new Date(2026, 11, 7, 9).toISOString() } },
      ["warning", "1 thing to look at", "Everything is up, but nobody is on call", "The next turn starts Monday 9:00 AM."], ["add_cover", "open_schedule"]],
    ["paged in another project", { waiting: { data: { here: [], elsewhere: true } } },
      ["success", "Nothing wrong here", "Storefront is working", "The incident above is in another project."], []],
    ["paged in another project, and no job here has run", { monitors: noMonitors, jobResults: { data: { total: 2, passed: 0 } }, waiting: { data: { here: [], elsewhere: true } } },
      ["neutral", "No problem found so far", "No job has a recent result", "This project has no monitors. The incident above is in another project."], []],
    ["checks stopped", { monitors: watched({ stoppedSince: at(-18) }) },
      ["warning", "No fresh results", "Checks have not run for 18 minutes", "We can't say if your sites work right now. This is usually a problem at Supercheck, not at your sites."], ["system_status"]],
    ["on-call could not be loaded", { waiting: "failed" }, ["neutral", "No problem found so far", "Everything we watch is working", "On-call could not be loaded. We keep trying."], []],
    ["failed jobs and on-call could not be loaded", { failedJobs: "failed", nobodyOnCall: "failed" }, ["neutral", "No problem found so far", "Everything we watch is working", "Failed jobs and on-call could not be loaded. We keep trying."], []],
    ["one check is overdue", { monitors: watched({ unchecked: [{ id: "m1", name: "Website" }] }) }, ["warning", "1 thing to look at", "Website has no fresh result", "Its last check is too old to say if it works."], ["open_monitor"]],
    ["several checks are overdue", { monitors: watched({ unchecked: [{ id: "m1", name: "Website" }, { id: "m2", name: "API" }] }) }, ["warning", "2 things to look at", "2 monitors have no fresh result", "Their last checks are too old to say if they work."], ["open_monitors"]],
  ])("%s", (_name, over, expected, buttons) => {
    const line = topLine({ ...base, ...over });
    expect(say(line)).toEqual(expected);
    expect(actions(line)).toEqual(buttons);
  });

  it("not live", () => {
    expect(say(notLiveLine(at(-3)))).toEqual(["neutral", "Not live", "This page stopped updating 3 minutes ago", "What you see below is from 2:38 PM. We keep trying, and it comes back by itself."]);
    expect(say(notLiveLine(null))[2]).toBe("This page could not be loaded");
  });

  it("a new project, until its steps are done, and never over bad news", () => {
    const clear = topLine(base);
    expect(say(withFirstSteps(clear, { done: 0, total: 4, site: "example.com" })).slice(1)).toEqual(["All clear", "example.com is up", "Four steps make this useful for your whole team."]);
    expect(say(withFirstSteps(clear, { done: 4, total: 4, site: "example.com" })).slice(2)).toEqual(["Everything we watch is working", "Alerts, team, on-call and status page are set up."]);
    const broken = topLine({ ...base, incident: incident() });
    expect(withFirstSteps(broken, { done: 1, total: 4, site: null })).toBe(broken);
  });
});

it("follows one order: each step taken away shows the next", () => {
  const all: TopLineInput = {
    ...base, incident: incident(), failedJobs: { data: [job] }, nobodyOnCall: { scheduleId: "s1", canCover: true, nextAt: null },
    services: { data: [{ id: "v1", name: "Checkout", state: "failing" }] }, openUpdates: { data: [{ id: "sp1", name: "Acme status" }] },
    monitors: watched({ counts: { ...counts, planned: 1 }, stoppedSince: at(-20), down: [down], planned: { names: ["Website"], until: null } }),
  };
  const kinds: string[] = [topLine(all).kind];
  const steps: Array<Partial<TopLineInput>> = [
    { monitors: watched({ counts: { ...counts, planned: 1 }, down: [down], planned: { names: ["Website"], until: null } }) },
    { incident: incident({ displayStatus: "monitoring" }) },
    { monitors: watched({ counts: { ...counts, planned: 1 }, planned: { names: ["Website"], until: null } }) },
    { incident: { data: null } },
    { services: { data: [] } },
    { nobodyOnCall: null },
    { failedJobs: { data: [] } },
    { monitors: watched() },
    { openUpdates: { data: [] } },
  ];
  let now = all;
  for (const step of steps) kinds.push(topLine((now = { ...now, ...step })).kind);
  expect(kinds).toEqual(["checks_stopped", "incident", "down", "watching", "service", "nobody_on_call", "job_failed", "planned", "open_update", "clear"]);
});

describe("never says more than is known", () => {
  it.each([["monitors", "Monitors could not be loaded"], ["incident", "Incidents could not be loaded"]] as const)("is not green when %s failed", (name, title) => {
    expect(say(topLine({ ...base, [name]: "failed" })).slice(0, 3)).toEqual(["warning", "Not sure", title]);
  });
  it.each(["failed", null] as const)("does not say that no incident is open when incidents are %s", (part) => {
    const line = topLine({ ...base, incident: part, monitors: watched({ down: [down] }) });
    expect(sentence(line.text, NOW)).toBe("Open it to see what failed.");
    expect(actions(line)).toEqual(["open_monitor"]);
  });
  it("does not say that all is up to someone who may not see monitors", () => {
    expect(say(topLine({ ...base, monitors: null })).slice(0, 3)).toEqual(["neutral", "No open incidents", "Nobody has reported a problem"]);
    expect(sentence(topLine({ ...base, monitors: null, failedJobs: { data: [job] } }).title, NOW)).toBe("Sign-in tests failed");
  });
  it("does not say that it works again while a monitor is not known to be up", () => {
    const line = topLine({ ...base, incident: incident({ displayStatus: "monitoring" }, { monitors: { up: 1, total: 2, closesItself: true } }) });
    expect(say(line).slice(2)).toEqual(["Checkout is failing", "A fix is in place, and we are checking that it holds."]);
  });
  it.each([["a check is overdue", { unchecked: [{ id: "m1", name: "Website" }] }], ["a monitor still waits", { counts: { ...counts, pending: 1 } }]])("does not say that everything else works while %s", (_name, over) => {
    const lines = [{ failedJobs: { data: [job] } }, { nobodyOnCall: { scheduleId: "s1", canCover: true, nextAt: null } }, { monitors: watched({ ...over, counts: { ...counts, ...("counts" in over ? over.counts : {}), planned: 1 } }) }]
      .map((rest) => topLine({ ...base, monitors: watched(over), ...rest }));
    expect(lines.map((line) => `${sentence(line.title, NOW)} ${sentence(line.text, NOW)}`).join(" ")).not.toMatch(/everything/i);
  });
  it("does not say that everything works while services could not be read", () => {
    const lines = [{ failedJobs: { data: [job] } }, { nobodyOnCall: { scheduleId: "s1", canCover: true, nextAt: null } }, { openUpdates: { data: [{ id: "sp1", name: "Acme status" }] } }, { monitors: watched({ counts: { ...counts, planned: 1 } }) }, {}]
      .map((over) => topLine({ ...base, services: "failed", ...over }));
    expect(lines.map((line) => `${sentence(line.title, NOW)} ${sentence(line.text, NOW)}`).join(" ")).not.toMatch(/everything/i);
  });
  it.each(["failedJobs", "nobodyOnCall", "waiting", "services"] as const)("does not say that everything else works during planned work while %s could not be read", (name) => {
    expect(sentence(topLine({ ...base, monitors: inPlannedWork, [name]: "failed" }).text, NOW)).toBe("Nobody is paged for this work.");
  });
  it("keeps what jobs did when a new project has steps left", () => {
    const line = topLine({ ...base, monitors: noMonitors, jobResults: { data: { total: 6, passed: 6 } } });
    expect(withFirstSteps(line, { done: 0, total: 4, site: null })).toBe(line);
  });
  it("keeps what is still unknown when a new project has steps left, and does not call that news", () => {
    const steps = { done: 0, total: 4, site: "example.com" };
    for (const over of [{ failedJobs: "failed" as const }, { monitors: watched({ counts: { ...counts, pending: 1 } }) }]) {
      const line = topLine({ ...base, ...over });
      expect(withFirstSteps(line, steps)).toBe(line);
    }
    expect(withFirstSteps(topLine(base), steps).key).toBe(topLine(base).key);
  });
  it("says when who was paged is not known, and when paging ended without an answer", () => {
    expect(say(topLine({ ...base, incident: incident({}, { paging: "failed" }) }))[3]).toBe("Nobody has acknowledged it yet. Who was paged could not be loaded.");
    expect(say(topLine({ ...base, incident: incident({}, { paging: { runId: "r1", status: "exhausted", now: null, next: null } }) }))[3]).toBe("Paging ended and nobody has acknowledged it.");
  });
  it("does not call a quiet update a page", () => {
    const quiet = (who: { id: string; name: string }) => topLine({ ...base, waiting: { data: { here: [{ id: "i1", sent: true }], elsewhere: false } }, incident: incident({}, { paging: { ...paged(who), now: { ...who, at: at(-4), sent: true, channel: false, quiet: true } } }) });
    expect(say(quiet({ id: ME, name: "Me" }))[3]).toBe("You were told without an alarm. Nobody has acknowledged it yet.");
    expect(say(quiet(PRIYA))[3]).toBe("Priya Nair was told without an alarm. Nobody has acknowledged it yet.");
    expect(sentence(quiet(PRIYA).pager![0]!.note, NOW)).toBe("Told 4 minutes ago");
  });
  it("does not call a page sent before it is", () => {
    const text = (who: { id: string | null; name: string }, here: Array<{ id: string; sent: boolean }> = []) =>
      say(topLine({ ...base, waiting: { data: { here, elsewhere: false } }, incident: incident({}, { paging: { ...paged(who), now: { ...who, at: at(0), sent: false, channel: who.id === null } } }) }))[3];
    expect(text(PRIYA)).toBe("Priya Nair is being paged. Nobody has acknowledged it yet.");
    expect(text({ id: null, name: "Ops channel" })).toBe("Ops channel is being alerted. Nobody has acknowledged it yet.");
    expect(text({ id: ME, name: "Me" }, [{ id: "i1", sent: false }])).toBe("You are being paged. Nobody has acknowledged it yet.");
    // An earlier page reached them.
    expect(text({ id: ME, name: "Me" }, [{ id: "i1", sent: true }])).toBe("You were paged. Nobody has acknowledged it yet.");
    const { pager } = topLine({ ...base, incident: incident({}, { paging: { ...paged(PRIYA), now: { ...PRIYA, at: at(0), sent: false, channel: false } } }) });
    expect(sentence(pager![0]!.note, NOW)).toBe("Being paged now");
  });
  it("says only that no incident is open for a monitor that is down", () => {
    const text = (...list: Array<typeof down>) => say(topLine({ ...base, monitors: watched({ down: list }) }))[3];
    expect(text({ ...down, opensIncidents: true })).toBe("No incident yet. One opens if checks keep failing.");
    expect(text(down, { ...down, id: "m2" })).toBe("No incident is open for them.");
  });
  it("keeps an open update in view without saying that all is up", () => {
    const line = topLine({ ...base, monitors: watched({ counts: { ...counts, pending: 1 } }), openUpdates: { data: [{ id: "sp1", name: "Acme status" }] } });
    expect(say(line).slice(1, 3)).toEqual(["1 thing to look at", "Acme status still shows a problem"]);
  });
  it("says nothing of incidents to someone who may not see them when a service fails", () => {
    expect(say(topLine({ ...base, incident: null, services: { data: [{ id: "v1", name: "Checkout", state: "failing" }] } }))[3]).toBe("Open the service to see why.");
  });
  it("tells a self-hosted reader about their workers, not about Supercheck", () => {
    const line = topLine({ ...base, isCloud: false, monitors: watched({ stoppedSince: at(-18) }) });
    expect(say(line)[3]).toBe("We can't say if your sites work right now. Check that your workers are running.");
    expect(actions(line)).toEqual(["open_monitors"]);
  });
});

it("names who was paged and who is next", () => {
  const { pager } = topLine({ ...base, incident: incident({}, { paging: paged({ id: ME, name: "Me" }) }) });
  expect(pager!.map(({ id, name, note }) => [id, name, sentence(note, NOW)])).toEqual([[ME, "Me", "Paged 4 minutes ago"], [null, "Sam Ortiz", "Next, in 1 minute"]]);
});

it("names both when one acknowledged what is assigned to another", () => {
  const { pager } = topLine({ ...base, incident: incident({ acknowledgedAt: at(0), assignee: PRIYA, acknowledgedBy: { id: ME, name: "Me" } }) });
  expect(pager!.map(({ id, note }) => [id, sentence(note, NOW)])).toEqual([[ME, "Acknowledged 2:41 PM"], ["priya", "Assigned"]]);
});

it("keeps its key while only the time passes, and changes it when somebody acknowledges", () => {
  const key = (over: Partial<OpenIncident>) => topLine({ ...base, incident: incident(over) }).key;
  expect(key({ openedAt: at(-9) })).toBe(key({}));
  expect(key({ acknowledgedAt: at(0) })).not.toBe(key({}));
  const again = (failing: string[]) => topLine({ ...base, incident: incident({ displayStatus: "monitoring" }, { monitors: { up: 0, total: 2, down: failing, closesItself: true } }) }).key;
  expect(new Set([key({}), again([]), again(["API"])]).size).toBe(3);
});

it("keeps the key phones know when a page waits in another project, also with only jobs here", () => {
  const jobs = { monitors: noMonitors, jobResults: { data: { total: 2, passed: 2 } } };
  expect(topLine({ ...base, ...jobs, waiting: { data: { here: [], elsewhere: true } } })).toMatchObject({ key: "clear:elsewhere", tone: "success" });
  expect(topLine({ ...base, ...jobs })).toMatchObject({ key: "clear:jobs" });
  // A page here whose incident is not in this snapshot yet: phones show a neutral line, never a green one.
  for (const part of [{}, jobs]) {
    expect(topLine({ ...base, ...part, waiting: { data: { here: [{ id: "new", sent: true }], elsewhere: true } } })).toMatchObject({ kind: "clear", tone: "neutral" });
  }
});
