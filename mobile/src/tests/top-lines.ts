/** One sentence of every kind, made by the server's own rule, for the tests. */
import { topLine, type TopLineInput, type TopLineKind } from "../../../app/src/lib/command-center/top-line";
import { notLiveLine } from "../../../app/src/lib/command-center/top-line";
import type { TopLine } from "@/lib/top-line";

export const AT = new Date().toISOString();
const counts = { up: 3, down: 0, planned: 0, paused: 0, pending: 0 };
type Monitors = Extract<TopLineInput["monitors"], { data: unknown }>["data"];
type Found = NonNullable<Extract<TopLineInput["incident"], { data: unknown }>["data"]>;

export const monitors = (change: Partial<Monitors> = {}): { data: Monitors } => ({
  data: { counts, stoppedSince: null, down: [], unchecked: [], planned: { names: [], until: null }, ...change },
});
export const input = (change: Partial<TopLineInput> = {}): TopLineInput => ({
  userId: "me", project: { id: "p1", name: "Storefront" }, isCloud: true,
  can: { acknowledge: true, declare: true, createMonitor: true, runJobs: true },
  monitors: monitors(), incident: { data: null }, failedJobs: { data: [] }, jobResults: null, services: { data: [] }, openUpdates: { data: [] },
  nobodyOnCall: null, waiting: { data: { here: [], elsewhere: false } },
  ...change,
});
export const worst = (change: Partial<Found["worst"]> = {}, rest: Partial<Found> = {}): Partial<TopLineInput> => ({
  incident: {
    data: {
      worst: { id: "i1", number: 12, title: "Checkout fails", severity: "sev1", displayStatus: "triggered", serviceName: "Checkout", openedAt: AT, openingAt: AT, acknowledgedAt: null, assignee: null, ...change },
      paging: { data: { runId: "run9", status: "paging", now: { id: "me", name: "Maya", at: AT, sent: true, channel: false, quiet: false }, next: { name: "Sam", at: new Date(Date.now() + 60_000).toISOString() } } },
      cause: "The payment service refuses connections.", monitors: { up: 0, total: 2, down: [], closesItself: true },
      ...rest,
    },
  },
});
export const failedJob = { jobId: "j1", jobName: "Sign-in tests", runId: "r1", at: AT };

export const LINES: Record<TopLineKind, TopLine> = {
  not_live: notLiveLine(AT),
  checks_stopped: topLine(input({ monitors: monitors({ stoppedSince: AT }) })),
  incident: topLine(input(worst())),
  watching: topLine(input(worst({ displayStatus: "monitoring" }))),
  down: topLine(input({ monitors: monitors({ counts: { ...counts, down: 1 }, down: [{ id: "m1", name: "Orders API", since: AT, opensIncidents: false }] }) })),
  service: topLine(input({ services: { data: [{ id: "s1", name: "Search", state: "degraded" }] } })),
  unknown: topLine(input({ incident: "failed" })),
  nothing_watched: topLine(input({ monitors: monitors({ counts: { ...counts, up: 0 } }) })),
  pending: topLine(input({ monitors: monitors({ counts: { ...counts, up: 0, pending: 1 } }) })),
  planned: topLine(input({ monitors: monitors({ counts: { ...counts, planned: 1 }, planned: { names: ["Website"], until: new Date(Date.now() + 3_600_000).toISOString() } }) })),
  nobody_on_call: topLine(input({ nobodyOnCall: { scheduleId: "sc1", canCover: true, nextAt: new Date(Date.now() + 3_600_000).toISOString() } })),
  job_failed: topLine(input({ failedJobs: { data: [failedJob] } })),
  unchecked: topLine(input({ monitors: monitors({ unchecked: [{ id: "m1", name: "Orders API" }] }) })),
  open_update: topLine(input({ openUpdates: { data: [{ id: "page", name: "Shop status" }] } })),
  clear: topLine(input()),
};
