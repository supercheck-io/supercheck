/**
 * The one sentence that says if something needs you. Web and phone show the same one, so the words are made here;
 * a moment stays a time, because only the screen knows the reader's time zone and how old the answer is.
 */
export type Moment = { at: string; as: "ago" | "for" | "in" | "clock" };
export type Words = Array<string | Moment>;

export type TopLineKind =
  | "not_live" | "checks_stopped" | "incident" | "watching" | "down" | "service" | "unknown" | "nothing_watched" | "pending" | "planned" | "nobody_on_call" | "job_failed" | "unchecked" | "open_update" | "clear";
export type TopLineTone = "failure" | "warning" | "success" | "planned" | "neutral";

export type TopLineAction =
  | { type: "acknowledge"; incidentId: string; number: number; runId: string | null; /** When the outage on screen began, for one that paged nobody. */ openingAt: string }
  | { type: "open_incident"; incidentId: string }
  | { type: "declare" | "open_monitor"; monitorId: string }
  | { type: "open_run"; runId: string }
  | { type: "run_again"; jobId: string; jobName: string }
  | { type: "add_cover" | "open_schedule"; scheduleId: string }
  | { type: "open_service"; serviceId: string }
  | { type: "open_status_page"; statusPageId: string }
  | { type: "open_services" | "open_status_pages" | "open_monitors" | "open_maintenance" | "add_website" | "add_other" | "system_status" };

/** Who was asked, and who is asked next. `id` is null for a channel or a group. */
export type Pager = { id: string | null; name: string; note: Words };

export type TopLine = {
  /** Changes when the news changes, not when only the time does. */
  key: string;
  kind: TopLineKind;
  tone: TopLineTone;
  state: Words;
  title: Words;
  text: Words;
  /** The cause AI found, when one is saved. */
  cause?: string;
  pager?: Pager[];
  /** First is the main one. */
  actions: TopLineAction[];
};

/** Null: this person may not see it. "failed": it could not be read, so nothing may be said about it. */
export type Part<T> = { data: T } | "failed" | null;

export type OpenIncident = {
  id: string;
  number: number;
  title: string;
  severity: string;
  displayStatus: string;
  serviceName: string | null;
  openedAt: string;
  /** Later than `openedAt` when it opened again. */
  openingAt: string;
  acknowledgedAt: string | null;
  assignee: { id: string; name: string } | null;
  /** Who stopped the paging. Not always the assignee: acknowledging keeps the one it has. */
  acknowledgedBy?: { id: string; name: string } | null;
};
export type Paging = {
  /** The outage on screen, so an old page never acknowledges a later one. */
  runId: string | null;
  status: string;
  now: { id: string | null; name: string; at: string; sent: boolean; channel: boolean; /** Told without an alarm, because it opens and closes a lot. */ quiet?: boolean } | null;
  next: { name: string; at: string } | null;
};
export type DownMonitor = { id: string; name: string; since: string | null; opensIncidents: boolean };

export type TopLineInput = {
  userId: string;
  project: { id: string; name: string };
  isCloud: boolean;
  can: { acknowledge: boolean; declare: boolean; createMonitor: boolean; runJobs: boolean };
  monitors: Part<{
    counts: { up: number; down: number; planned: number; paused: number; pending: number };
    /** Set while no check of this project has come in for too long. */
    stoppedSince: string | null;
    /** Down, and part of no open incident. */
    down: DownMonitor[];
    /** Stored as up or waiting, but their check is overdue: they may not count as working. */
    unchecked: Array<{ id: string; name: string }>;
    planned: { names: string[]; until: string | null };
  }>;
  /** The worst open incident, with its paging and the state of its monitors. */
  incident: Part<{ worst: OpenIncident; paging: Part<Paging>; cause: string | null; monitors: { up: number; total: number; /** Names of those that are down now. */ down: string[]; closesItself: boolean; /** Its monitor alerts opened it and have all recovered. */ alertsRecovered?: boolean } } | null>;
  failedJobs: Part<Array<{ jobId: string; jobName: string; runId: string; at: string }>>;
  /** How the jobs of a project without monitors did: how many there are, and how many passed their last run. */
  jobResults: Part<{ total: number; passed: number }>;
  /** Services that do not work well by their own page's count. */
  services: Part<Array<{ id: string; name: string; state: "failing" | "degraded" }>>;
  /** Published status pages that show visitors an open problem. */
  openUpdates: Part<Array<{ id: string; name: string }>>;
  /** Set while this project has schedules, nobody is on any of them, and nobody is paged without one. */
  nobodyOnCall: { scheduleId: string; canCover: boolean; nextAt: string | null } | "failed" | null;
  /** Incidents where this person was asked and nobody has answered, in this project and in others. `sent` is false while the page is still on its way. */
  waiting: Part<{ here: Array<{ id: string; sent: boolean }>; elsewhere: boolean }>;
};

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
const upper = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** Acknowledged by one person and assigned to another: neither may be told that the other has it. */
export const splitHolders = ({ acknowledgedAt, acknowledgedBy, assignee }: OpenIncident) => (acknowledgedAt && acknowledgedBy && acknowledgedBy.id !== assignee?.id ? acknowledgedBy : null);

function handledBy(input: TopLineInput, incident: OpenIncident, paging: Part<Paging>): Words {
  const mine = incident.assignee?.id === input.userId;
  if (incident.acknowledgedAt) {
    const by = splitHolders(incident);
    if (by) return [`${by.id === input.userId ? "You" : by.name} acknowledged it. ${incident.assignee ? `It is assigned to ${mine ? "you" : incident.assignee.name}.` : "It is assigned to nobody."}`];
    if (mine) return ["You are handling it. Nobody else is paged."];
    return [incident.assignee ? `${incident.assignee.name} is handling it.` : "It is acknowledged."];
  }
  const asked = paging && paging !== "failed" ? paging.data : null;
  const now = asked?.now;
  const me = input.waiting && input.waiting !== "failed" ? input.waiting.data.here.find((mine) => mine.id === incident.id) : undefined;
  if (now?.quiet) return [`${now.id === input.userId ? "You were" : `${now.name} was`} told without an alarm. Nobody has acknowledged it yet.`];
  if (me || now?.id === input.userId) return [`You ${me?.sent || (now?.id === input.userId && now.sent) ? "were" : "are being"} paged. Nobody has acknowledged it yet.`];
  if (now) return [`${now.name} ${now.sent ? "was" : "is being"} ${now.channel ? "alerted" : "paged"}. Nobody has acknowledged it yet.`];
  if (asked?.status === "exhausted") return ["Paging ended and nobody has acknowledged it."];
  if (mine) return ["It is assigned to you. Nobody has acknowledged it yet."];
  if (incident.assignee) return [`It is assigned to ${incident.assignee.name}. Nobody has acknowledged it yet.`];
  if (paging === "failed") return ["Nobody has acknowledged it yet. Who was paged could not be loaded."];
  return ["Nobody has acknowledged it yet."];
}

function pagerOf(incident: OpenIncident, paging: Part<Paging>): Pager[] {
  const by = splitHolders(incident);
  if (by) return [{ ...by, note: ["Acknowledged ", { at: incident.acknowledgedAt!, as: "clock" }] }, ...(incident.assignee ? [{ ...incident.assignee, note: ["Assigned"] }] : [])];
  if (incident.acknowledgedAt) return incident.assignee ? [{ ...incident.assignee, note: ["Has it since ", { at: incident.acknowledgedAt, as: "clock" }] }] : [];
  if (!paging || paging === "failed") return [];
  const { now, next } = paging.data;
  return [
    ...(now ? [{ id: now.id, name: now.name, note: (now.sent ? [now.quiet ? "Told " : now.channel ? "Alerted " : "Paged ", { at: now.at, as: "ago" }] : [now.quiet ? "Being told now" : now.channel ? "Being alerted now" : "Being paged now"]) satisfies Words }] : []),
    ...(next ? [{ id: null, name: next.name, note: ["Next, ", { at: next.at, as: "in" }] satisfies Words }] : []),
  ];
}

type Found = NonNullable<Exclude<TopLineInput["incident"], "failed" | null>["data"]>;

/** Somebody has it and what opened it has recovered: it stays open until a person resolves it, but nothing is broken now. */
function hasRecovered({ worst, monitors }: Found) {
  return worst.displayStatus !== "monitoring" && Boolean(worst.acknowledgedAt) && Boolean(monitors.alertsRecovered) && monitors.total > 0 && monitors.up === monitors.total;
}

function incidentLine(input: TopLineInput, found: Found): TopLine {
  const { worst, paging, cause, monitors } = found;
  const open: TopLineAction = { type: "open_incident", incidentId: worst.id };
  const monitoring = worst.displayStatus === "monitoring";
  const failing = monitoring ? monitors.down : [];
  const recovered = hasRecovered(found);
  if (recovered || (monitoring && !failing.length)) {
    const back = monitors.total > 0 && monitors.up === monitors.total;
    const again = recovered ? " again" : "";
    const ups = monitors.total === 1 ? `Its monitor is up${again}.` : monitors.total === 2 ? `Both monitors are up${again}.` : `All ${monitors.total} monitors are up${again}.`;
    return {
      key: `watching:${worst.id}:${recovered ? "recovered" : back}`, kind: "watching", tone: "warning", state: [recovered ? "Recovered" : "Watching the fix"],
      title: [back && worst.serviceName ? `${worst.serviceName} is working again` : worst.title],
      text: [back ? `${ups} ${monitors.closesItself ? "The incident closes when it stays that way." : "Resolve the incident when you are sure."}` : "A fix is in place, and we are checking that it holds."],
      ...(recovered ? { ...(cause ? { cause } : {}), pager: pagerOf(worst, paging) } : {}),
      actions: [open],
    };
  }
  const acknowledge = !worst.acknowledgedAt && input.can.acknowledge;
  return {
    key: `incident:${worst.id}:${worst.acknowledgedAt ? "acknowledged" : "open"}${failing.length ? ":again" : ""}`, kind: "incident", tone: "failure",
    state: [`${worst.severity.toUpperCase()}, open for `, { at: worst.openedAt, as: "for" }],
    title: [failing.length === 1 ? `${failing[0]} is down again` : failing.length ? `${failing.length} monitors are down again` : worst.title], text: handledBy(input, worst, paging),
    ...(cause ? { cause } : {}), pager: pagerOf(worst, paging),
    actions: acknowledge ? [{ type: "acknowledge", incidentId: worst.id, number: worst.number, runId: paging && paging !== "failed" ? paging.data.runId : null, openingAt: worst.openingAt }, open] : [open],
  };
}

function downLine(input: TopLineInput, down: DownMonitor[]): TopLine {
  const [first] = down as [DownMonitor, ...DownMonitor[]];
  const single = down.length === 1;
  // Without a view of incidents, nothing may be said about them.
  const known = input.incident !== null && input.incident !== "failed";
  const text = !known ? "Open it to see what failed."
    : !single ? "No incident is open for them."
    : first.opensIncidents ? "No incident yet. One opens if checks keep failing."
    : "No incident is open. This monitor is set not to open one.";
  return {
    key: `down:${down.map((monitor) => monitor.id).sort().join()}`, kind: "down", tone: "failure",
    state: single && first.since ? ["Down for ", { at: first.since, as: "for" }] : ["Down now"],
    title: [single ? `${first.name} is down` : `${down.length} monitors are down`],
    text: [text],
    actions: single
      ? [...(input.can.declare && known ? [{ type: "declare", monitorId: first.id } as const] : []), { type: "open_monitor", monitorId: first.id }]
      : [{ type: "open_monitors" }],
  };
}

function serviceLine(input: TopLineInput, bad: Array<{ id: string; name: string; state: "failing" | "degraded" }>): TopLine {
  const one = bad.length === 1 ? bad[0]! : null;
  const failing = bad.some((service) => service.state === "failing");
  const open = input.incident ? `No incident is open for ${one ? "it" : "them"}. ` : "";
  return {
    key: `service:${bad.map((service) => `${service.id}:${service.state}`).sort().join()}`, kind: "service", tone: failing ? "failure" : "warning", state: [failing ? "Failing" : "Degraded"],
    title: [one ? `${one.name} is ${one.state}` : `${bad.length} services are failing or degraded`],
    text: [`${open}Open ${one ? "the" : "a"} service to see why.`],
    actions: one ? [{ type: "open_service", serviceId: one.id }] : [{ type: "open_services" }],
  };
}

/** In this order: checks stopped, the worst incident, down without an incident, an incident whose fix is being watched, a service that fails, nobody on call, a failed job, nothing watched, planned work, no result yet, one check overdue, an update left open, all clear. */
export function topLine(input: TopLineInput): TopLine {
  const monitors = input.monitors && input.monitors !== "failed" ? input.monitors.data : null;
  const incident = input.incident && input.incident !== "failed" ? input.incident.data : null;

  if (monitors?.stoppedSince) {
    return {
      key: "checks_stopped", kind: "checks_stopped", tone: "warning", state: ["No fresh results"],
      title: ["Checks have not run for ", { at: monitors.stoppedSince, as: "for" }],
      text: [`We can't say if your sites work right now.${input.isCloud ? " This is usually a problem at Supercheck, not at your sites." : " Check that your workers are running."}`],
      actions: input.isCloud ? [{ type: "system_status" }] : [{ type: "open_monitors" }],
    };
  }
  const watching = incident && (hasRecovered(incident) || (incident.worst.displayStatus === "monitoring" && !incident.monitors.down.length));
  if (incident && !watching) return incidentLine(input, incident);
  if (monitors?.down.length) return downLine(input, monitors.down);
  if (incident) return incidentLine(input, incident);

  // Never green about something that could not be read.
  const missing = [...(input.monitors === "failed" ? ["Monitors"] : []), ...(input.incident === "failed" ? ["Incidents"] : [])];
  if (missing.length) {
    return {
      key: `unknown:${missing.join()}`, kind: "unknown", tone: "warning", state: ["Not sure"],
      title: [`${missing.join(" and ").replace("and I", "and i")} could not be loaded`],
      text: ["We can't say if something is wrong. We keep trying."], actions: [],
    };
  }

  if (input.services && input.services !== "failed" && input.services.data.length) return serviceLine(input, input.services.data);

  const counts = monitors?.counts;
  const unchecked = monitors?.unchecked ?? [];
  // A service can fail while its monitors are up.
  const working = Boolean(counts?.up && !counts.pending && !unchecked.length && input.services !== "failed");
  const allUp = working && !counts!.planned;

  const jobs = input.failedJobs && input.failedJobs !== "failed" ? input.failedJobs.data : [];
  const but = allUp ? "Everything is up, but " : "";
  if (input.nobodyOnCall && input.nobodyOnCall !== "failed") {
    const { scheduleId, canCover, nextAt } = input.nobodyOnCall;
    return {
      key: "nobody_on_call", kind: "nobody_on_call", tone: "warning", state: ["1 thing to look at"], title: [but ? `${but}nobody is on call` : "Nobody is on call"],
      text: nextAt ? ["The next turn starts ", { at: nextAt, as: "clock" }, "."] : ["No turn is planned in the next 30 days."],
      actions: [...(canCover ? [{ type: "add_cover", scheduleId } as const] : []), { type: "open_schedule", scheduleId }],
    };
  }
  if (jobs.length) {
    const [job] = jobs as [(typeof jobs)[number]];
    const rest = allUp ? " Everything we watch is working." : "";
    return {
      key: `job_failed:${jobs.map((failed) => failed.runId).join()}`, kind: "job_failed", tone: "warning", state: [`${plural(jobs.length, "thing")} to look at`],
      title: [but + (jobs.length === 1 ? `${job.jobName} failed` : `${jobs.length} jobs failed`)],
      text: jobs.length === 1 ? ["The last run failed ", { at: job.at, as: "ago" }, `.${rest}`] : [`The last run of each one failed.${rest}`],
      actions: jobs.length === 1 ? [{ type: "open_run", runId: job.runId }, ...(input.can.runJobs ? [{ type: "run_again", jobId: job.jobId, jobName: job.jobName } as const] : [])] : [],
    };
  }

  // A project can have only jobs: then those say how it does.
  const jobsOnly = counts && !counts.up && !counts.planned && !counts.pending && !counts.paused && (input.jobResults === "failed" || input.jobResults?.data.total) ? input.jobResults : null;
  if (counts && !counts.up && !counts.planned && !counts.pending && !jobsOnly) {
    if (counts.paused) {
      return { key: "nothing_watched:paused", kind: "nothing_watched", tone: "neutral", state: ["Paused"], title: ["All monitors are paused"], text: ["Resume one to see if it works."], actions: [{ type: "open_monitors" }] };
    }
    return {
      key: "nothing_watched", kind: "nothing_watched", tone: "neutral", state: ["Nothing is watched yet"], title: ["Add the first thing to watch"],
      text: ["A website, an API or a nightly script. The first result takes a few seconds."],
      actions: input.can.createMonitor ? [{ type: "add_website" }, { type: "add_other" }] : [],
    };
  }

  if (counts?.planned) {
    const { names, until } = monitors!.planned;
    const subject = names.length === 1 ? `${names[0]} is` : `${plural(counts.planned, "monitor")} ${counts.planned === 1 ? "is" : "are"}`;
    const restWorks = working && ![input.failedJobs, input.nobodyOnCall, input.waiting].includes("failed");
    return {
      key: "planned", kind: "planned", tone: "planned", state: ["Planned work"],
      title: until ? [`${subject} in planned work until `, { at: until, as: "clock" }] : [`${subject} in planned work`],
      text: [`${restWorks ? "Everything else is working. " : ""}Nobody is paged for this work.`], actions: [{ type: "open_maintenance" }],
    };
  }
  if (counts?.pending && !counts.up) {
    return { key: "pending", kind: "pending", tone: "neutral", state: ["Waiting for checks"], title: ["No results yet"], text: ["The first result takes a few seconds."], actions: [{ type: "open_monitors" }] };
  }

  if (unchecked.length) {
    const one = unchecked.length === 1 ? unchecked[0]! : null;
    return {
      key: `unchecked:${unchecked.map((monitor) => monitor.id).sort().join()}`, kind: "unchecked", tone: "warning", state: [`${plural(unchecked.length, "thing")} to look at`],
      title: [one ? `${one.name} has no fresh result` : `${unchecked.length} monitors have no fresh result`], text: [one ? "Its last check is too old to say if it works." : "Their last checks are too old to say if they work."],
      actions: one ? [{ type: "open_monitor", monitorId: one.id }] : [{ type: "open_monitors" }],
    };
  }
  const openUpdates = input.openUpdates && input.openUpdates !== "failed" ? input.openUpdates.data : [];
  if (openUpdates.length) {
    const one = openUpdates.length === 1 ? openUpdates[0]! : null;
    return {
      key: `open_update:${openUpdates.map((page) => page.id).sort().join()}`, kind: "open_update", tone: "warning", state: [`${plural(openUpdates.length, "thing")} to look at`],
      title: [but + (one ? `${one.name} still shows a problem` : `${openUpdates.length} status pages still show a problem`)], text: [`Close the ${one ? "update" : "updates"} there when it is over.`],
      actions: one ? [{ type: "open_status_page", statusPageId: one.id }] : [{ type: "open_status_pages" }],
    };
  }
  const elsewhere = input.waiting !== "failed" && (input.waiting?.data.elsewhere ?? false);
  if (!monitors) {
    return { key: "clear:no_monitors", kind: "clear", tone: "neutral", state: ["No open incidents"], title: ["Nobody has reported a problem"], text: ["You do not have access to this project's monitors."], actions: [] };
  }
  // A page here without its incident: it opened between the two reads, so this is not an all clear.
  if (input.waiting && input.waiting !== "failed" && input.waiting.data.here.length) {
    return { key: "clear:changing", kind: "clear", tone: "neutral", state: ["Something just changed"], title: ["A new incident is waiting for you"], text: ["It shows here in a moment."], actions: [] };
  }
  const waitingFirst = counts!.pending ? `${plural(counts!.pending, "monitor")} still ${counts!.pending === 1 ? "waits" : "wait"} for a first check.` : null;
  // What is up may be said; that nothing else needs you may not.
  const lost = [
    ...(jobsOnly === "failed" ? ["jobs"] : input.failedJobs === "failed" ? ["failed jobs"] : []), ...(input.services === "failed" ? ["services"] : []), ...(input.openUpdates === "failed" ? ["status pages"] : []),
    ...(input.nobodyOnCall === "failed" || input.waiting === "failed" ? ["on-call"] : []),
  ];
  if (lost.length) {
    return {
      key: `clear:lost:${lost.join()}`, kind: "clear", tone: "neutral", state: ["No problem found so far"], title: [input.services === "failed" || !counts!.up ? "No monitor is down" : "Everything we watch is working"],
      text: [`${upper([lost.slice(0, -1).join(", "), lost.at(-1)].filter(Boolean).join(" and "))} could not be loaded. We keep trying.`], actions: [],
    };
  }
  if (jobsOnly && jobsOnly !== "failed") {
    const { total, passed } = jobsOnly.data;
    const all = passed === total;
    return {
      // Phones hide a green line while a page waits, unless its key says that the page is in another project.
      key: elsewhere ? "clear:elsewhere" : "clear:jobs", kind: "clear", tone: all ? "success" : "neutral", state: [all ? "All clear" : "No problem found so far"],
      title: [!passed ? "No job has a recent result" : !all ? `${passed} of ${total} jobs passed their last run` : total === 1 ? "Your job passed its last run" : `All ${total} jobs passed their last run`],
      text: [`${passed && !all ? "The others have no recent result. " : ""}This project has no monitors.${elsewhere ? " The incident above is in another project." : ""}`], actions: [],
    };
  }
  if (elsewhere) {
    return { key: "clear:elsewhere", kind: "clear", tone: "success", state: ["Nothing wrong here"], title: [`${input.project.name} is working`], text: ["The incident above is in another project."], actions: [] };
  }
  return {
    // Only the plain one makes room for a new project's own words.
    key: waitingFirst ? "clear:waiting" : input.incident === null ? "clear:no_incidents" : "clear", kind: "clear", tone: "success", state: ["All clear"], title: ["Everything we watch is working"],
    text: [waitingFirst ?? (input.incident === null ? "You do not have access to this project's incidents." : "No open incidents.")],
    actions: [],
  };
}

/** After this long without an answer the page may be wrong, so it must not look right. */
export const NOT_LIVE_AFTER_MS = 2 * 60_000;

/** The screen decides this one: a page that gets no answer cannot be told so. `lastAt` is null when there never was an answer. */
/** Bad news that this line takes the place of: it is nowhere else on the page. Only links, since what an action would answer is old. */
const lastNews = (last?: TopLine) => last && ["failure", "warning"].includes(last.tone)
  ? { text: [" Last known: ", ...last.title, "."], actions: last.actions.filter(({ type }) => type.startsWith("open_")) }
  : { text: [], actions: [] };

export function notLiveLine(lastAt: string | null, last?: TopLine): TopLine {
  const news = lastNews(last);
  return {
    key: "not_live", kind: "not_live", tone: "neutral", state: ["Not live"], actions: news.actions,
    title: lastAt ? ["This page stopped updating ", { at: lastAt, as: "ago" }] : ["This page could not be loaded"],
    text: lastAt ? ["What you see below is from ", { at: lastAt, as: "clock" }, ". We keep trying, and it comes back by itself.", ...news.text] : ["We keep trying, and it comes back by itself."],
  };
}

/** Back on a tab that was away for a while: the old answer is not green, and not yet lost either. */
export function updatingLine(lastAt: string, last?: TopLine): TopLine {
  const news = lastNews(last);
  return { key: "updating", kind: "not_live", tone: "neutral", state: ["Updating"], title: ["Getting the latest"], text: ["What you see below is from ", { at: lastAt, as: "clock" }, ".", ...news.text], actions: news.actions };
}

const LEFT = ["", "One step makes", "Two steps make", "Three steps make", "Four steps make"];

/** A new project's "all clear" says what is watched and what is left to set up. Bad news stays as it is, and so does the key: it is the same news. */
export function withFirstSteps(line: TopLine, steps: { done: number; total: number; site: string | null }): TopLine {
  if (line.kind !== "clear" || line.key !== "clear") return line;
  const left = steps.total - steps.done;
  if (!left) return { ...line, text: [steps.total === 4 ? "Alerts, team, on-call and status page are set up." : "Everything is set up."] };
  return { ...line, title: steps.site ? [`${steps.site} is up`] : line.title, text: [`${LEFT[left]} this useful for your whole team.`] };
}
