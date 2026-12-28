/**
 * One outage pages a person once. Every incident keeps its own run and pages; only the messages are put together, per
 * person, project and method. `joined_id` says which page one went out with: a page that is not more severe than that one
 * was quiet, a more severe one sounded and continued the group. A group is the run of its first page: that is one incident
 * in one open period, so a later step stays in it and an incident that was opened again does not.
 */
import { and, eq, isNotNull, or, sql, type SQL } from "drizzle-orm";

import { onCallDeliveries as deliveries, onCallRuns, sreIncidents } from "@/db/schema";
import { db } from "@/utils/db";

import type { Delivery } from "./engine";
import { messageNeeded, passedOn, passedOnNow, questionOpen, runStillNeeded, stepStillRuns } from "./still-needed";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Severity = NonNullable<Delivery["severity"]>;
export type Person = Pick<Delivery, "organizationId" | "projectId" | "userId" | "method">;
/** Pages that go out as one message, most severe first. `root`: the group they become part of, `first` its first page. `passed`: someone chose this person for it. `joined`: another page sounded for them. `quiet`: the phone made no sound, decided when it was sent. */
export type Batch = { pages: Delivery[]; root?: string; first?: string; passed?: boolean; joined?: boolean; quiet?: boolean };
/** The group of a message, also of one that starts its own. One to an admin is no page: with the group of a page they also got, whatever ends the page would replace it. */
export const groupOf = ({ pages: [page], root, first }: Batch) => page!.kind === "fallback" ? first ?? page!.id : root ?? page!.runId!;

/** Longer than any send can take (page-send bounds it), so a live app never loses its claim. More than 20 seconds above the longest retry wait, see `inFlight`. */
export const LEASE_SECONDS = 150;
const RING_SECONDS = 50;
/** A phone rings about once a minute: the timer looks every 15 seconds. */
export const ringAgainAt = sql`now() + make_interval(secs => ${RING_SECONDS})`;
/** The alarm lasts this long. A quiet message on the same notification would cut it off, so one that joins waits for its end. */
const ALARM_SECONDS = 30;
/** When the alarm that began with the last ring ends, from the time of the next one. */
const alarmEnds = (nextRing: SQL) => sql`(${nextRing} - make_interval(secs => ${RING_SECONDS - ALARM_SECONDS}))`;
/** A page rings again while its own step waits for an answer. `d` is the page, `r` its run. */
const stepWaits = sql`(r.status = 'paging' AND r.position = d.position + 1 AND r.next_step_at > now())`;
/** An email that waits goes out this long before a step ends: the timer looks every 15 seconds. */
const BEFORE_STEP_ENDS = sql`interval '20 seconds'`;
const WINDOW = sql`interval '2 minutes'`;
/** How long a page waits for one that is still going out. */
const WAIT_SECONDS = 20;

/** Always the first lock of its transaction, so whoever holds it waits for nobody: the rows are taken with SKIP LOCKED. */
async function lockPerson(tx: Tx, page: Person) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`on-call:${page.projectId}:${page.userId}:${page.method}`}, 0))`);
}

/** The person's pages with the group each is in. The first page keeps its group together whatever became of it: passed on, failed or acknowledged. */
const grouped = (page: Omit<Person, "method">, method?: Person["method"], only = sql`true`) => sql`mine AS (
  SELECT d.id, d.run_id, d.method, d.status, d.severity, d.sent_at, d.ring_at, d.retry_at, d.joined_id, coalesce(o.id, d.id) AS first, coalesce(o.run_id, d.run_id) AS root,
    (d.joined_id IS NULL OR d.severity < t.severity) AS sounded
  FROM on_call_deliveries d LEFT JOIN on_call_deliveries t ON t.id = d.joined_id LEFT JOIN on_call_deliveries o ON o.id = coalesce(t.joined_id, d.joined_id)
  WHERE d.organization_id = ${page.organizationId}::uuid AND d.project_id = ${page.projectId}::uuid AND d.user_id = ${page.userId}::uuid
    AND d.kind = 'page' AND ${only} ${method ? sql`AND d.method = ${method}` : sql``})`;

/** The only pages another one may be quiet for: it sounded in the last two minutes, and its step still waits for this person. `m` is the page in `mine`, `d` its row, `r` the run, `i` the incident. */
const sounding = (method: Person["method"]) => sql`(m.status = 'sent' AND m.sounded AND m.severity IS NOT NULL AND m.sent_at > now() - ${WINDOW} AND ${runStillNeeded(sql`m.run_id`)}
  AND ${stepWaits} AND ${method === "push" ? sql`m.ring_at < 'infinity'` : sql`NOT ${passedOn(sql`m.run_id`, sql`d.user_id`, sql`d.created_at`)}`})`;
/** The less severe of what it sounded for and what it is now. */
const soundedAs = sql`greatest(m.severity, i.severity)`;

/** This row, as long as nobody else claimed it or paged this person anew: `retry_at` is different for each claim. A Date has no microseconds. */
export const ownClaim = (page: Delivery, status: "pending" | "cancelled" = "pending") => and(eq(deliveries.id, page.id), eq(deliveries.status, status), sql`date_trunc('milliseconds', ${deliveries.retryAt}) = ${page.retryAt.toISOString()}::timestamptz`);

const uuids = (ids: string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;
/** These rows, without waiting for one that someone else is changing. */
const free = (ids: SQL, extra: SQL) => sql`(SELECT x.id FROM on_call_deliveries x WHERE x.id IN (${ids}) AND ${extra} FOR UPDATE SKIP LOCKED)`;

/** `wait`: until when a quiet page would cut off the alarm of its group. `again`: one of these incidents was in it already, so its next step, or its new outage, must be heard. */
type Sound = { id: string; first: string; root: string; severity: Severity; until: string; wait: string | null; again: boolean; /** That was an outage before this one. */ reopened: boolean };
type InFlight = { severity: Severity; until: string };

/** What sounded for this person in the last two minutes and still needs them, and what is going out now. One statement: a page that is sent meanwhile is in exactly one of the two. */
async function soundsOf(tx: Tx, page: Person, incidentIds: string[]): Promise<{ sounds: Sound[]; inFlight: InFlight[] }> {
  const rows = await tx.execute<Sound & { flying: boolean }>(sql`WITH ${grouped(page, page.method)}
    SELECT false AS flying, m.id, m.first, m.root, ${soundedAs} AS severity, m.sent_at AS at, least(m.sent_at + ${WINDOW}, r.next_step_at - ${BEFORE_STEP_ENDS}) AS until,
      CASE WHEN ${alarmEnds(sql`next.ring`)} > now() THEN ${alarmEnds(sql`next.ring`)} END AS wait,
      EXISTS (SELECT 1 FROM mine g JOIN on_call_runs gr ON gr.id = g.run_id WHERE g.root = m.root AND g.status = 'sent' AND gr.incident_id = ANY(${uuids(incidentIds)})) AS again,
      EXISTS (SELECT 1 FROM mine g JOIN on_call_runs gr ON gr.id = g.run_id JOIN sre_incidents gi ON gi.id = gr.incident_id WHERE g.root = m.root AND gi.id = ANY(${uuids(incidentIds)}) AND gr.opened_at <> coalesce(gi.reopened_at, gi.created_at)) AS reopened
    FROM mine m JOIN on_call_deliveries d ON d.id = m.id JOIN on_call_runs r ON r.id = m.run_id JOIN sre_incidents i ON i.id = r.incident_id
      CROSS JOIN LATERAL (SELECT min(g.ring_at) AS ring FROM mine g JOIN on_call_deliveries d ON d.id = g.id JOIN on_call_runs r ON r.id = g.run_id WHERE g.root = m.root AND g.ring_at < 'infinity' AND ${stepWaits}) next
    WHERE ${sounding(page.method)}
    UNION ALL
    SELECT true, f.id, f.first, f.root, f.severity, NULL, f.retry_at - make_interval(secs => ${LEASE_SECONDS - WAIT_SECONDS}), NULL, false, false
    FROM mine f JOIN on_call_deliveries d ON d.id = f.id JOIN on_call_runs r ON r.id = f.run_id WHERE ${stepWaits} AND f.status = 'pending' AND f.joined_id IS NULL AND f.severity IS NOT NULL
      AND f.retry_at > now() + make_interval(secs => ${LEASE_SECONDS - WAIT_SECONDS})
    ORDER BY at DESC NULLS LAST`);
  return { sounds: rows.filter((row) => !row.flying), inFlight: rows.filter((row) => row.flying) };
}

/** Which group a page may join. Whether it really does is decided when it is sent, see `mayJoin`. It waits only for one that may sound in a moment. */
export function ringOrJoin(severity: Severity, { sounds, inFlight }: { sounds: Sound[]; inFlight: InFlight[] }): { join: Sound } | { wait: string } | { ring: true; group?: Sound } {
  const join = sounds.find((sound) => severity >= sound.severity && !sound.again);
  if (join) return { join };
  const ahead = inFlight.find((page) => severity >= page.severity);
  return ahead ? { wait: ahead.until } : { ring: true, group: sounds.find((sound) => severity < sound.severity && !sound.reopened) };
}

/** Claims this page with everything else that is due for the person, as one message. Undefined when it has to wait, or someone else has it. */
export async function claimPages(tx: Tx, seed: Delivery): Promise<Batch | undefined> {
  await lockPerson(tx, seed);
  const push = seed.method === "push";
  const rows = await tx.select({
    id: deliveries.id, incidentId: sreIncidents.id, joinedId: deliveries.joinedId, severity: sreIncidents.severity, urgent: sql<boolean>`(${deliveries.attempts} > 0 OR ${onCallRuns.nextStepAt} <= now() + ${BEFORE_STEP_ENDS})`, due: sql<boolean>`${deliveries.retryAt} <= now()`,
    // Written in the same transaction as the page, so with the same time.
    passed: sql<boolean>`EXISTS (SELECT 1 FROM sre_incident_timeline_events t WHERE t.incident_id = ${sreIncidents.id} AND t.created_at = ${deliveries.createdAt} AND t.event_data->>'state' = 'passed')`,
  }).from(deliveries).innerJoin(onCallRuns, eq(onCallRuns.id, deliveries.runId)).innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .where(and(
      eq(deliveries.organizationId, seed.organizationId), eq(deliveries.projectId, seed.projectId), eq(deliveries.userId, seed.userId!), eq(deliveries.method, seed.method),
      eq(deliveries.kind, "page"), eq(deliveries.status, "pending"), isNotNull(deliveries.position),
      // One that only waits for another goes along with whatever is sent now.
      sql`(${deliveries.retryAt} <= now() OR ${deliveries.attempts} = 0)`,
      runStillNeeded(sql`${deliveries.runId}`),
      push ? sql`${onCallRuns.status} = 'paging' AND ${deliveries.position} >= ${onCallRuns.position} - 1` : undefined,
    ))
    .orderBy(sreIncidents.severity, sreIncidents.incidentNumber, deliveries.id).for("update", { of: deliveries, skipLocked: true });
  const first = rows.find((row) => row.id === seed.id && row.due);
  if (!first) return;
  // An email that joined waits for the two minutes to end, or almost for the step of either, then goes with the others that did. A phone decides again each time.
  const followUp = !push && !first.passed && first.joinedId !== null;
  // Someone chose this person for it, so it sounds on its own.
  const chosen = first.passed ? [first] : rows.filter((row) => !row.passed && (push || (row.joinedId !== null) === followUp));
  const these = sql`${deliveries.id} = ANY(${uuids(chosen.map((row) => row.id))})`;
  const others = await soundsOf(tx, seed, chosen.map((row) => row.incidentId));
  // One that was tried before does not wait again: newer pages could hold it back until its step is over. Nor does one whose step ends in a moment.
  if (chosen.some((row) => row.urgent)) others.inFlight = [];
  const decision = first.passed || followUp ? { ring: true as const, group: undefined } : ringOrJoin(chosen[0]!.severity, others);
  if ("wait" in decision) {
    await tx.update(deliveries).set({ retryAt: sql`${decision.wait}::timestamptz` }).where(these);
    return;
  }
  const join = "join" in decision ? decision.join : undefined;
  if (join && !push) {
    await tx.update(deliveries).set({ joinedId: join.id, retryAt: sql`least(${join.until}::timestamptz, (SELECT r.next_step_at - ${BEFORE_STEP_ENDS} FROM on_call_runs r WHERE r.id = ${deliveries.runId}))` }).where(these);
    return;
  }
  if (join?.wait) {
    await tx.update(deliveries).set({ retryAt: sql`${join.wait}::timestamptz` }).where(these);
    return;
  }
  const claimed = await tx.update(deliveries).set({
    attempts: sql`${deliveries.attempts} + 1`, retryAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
    severity: sql`(SELECT i.severity FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id WHERE r.id = ${deliveries.runId})`,
    ...(followUp ? {} : { joinedId: join?.id ?? null }),
  }).where(these).returning();
  const group = join ?? ("ring" in decision ? decision.group : undefined);
  const order = chosen.map((row) => row.id);
  return {
    pages: claimed.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)),
    root: group?.root, first: group?.first, passed: first.passed, joined: Boolean(join) || followUp,
  };
}

/** Claims every question that is due for the person, as one message. */
export async function claimQuestions(tx: Tx, seed: Delivery): Promise<Batch | undefined> {
  await lockPerson(tx, seed);
  const rows = await tx.select({ id: deliveries.id }).from(deliveries).innerJoin(onCallRuns, eq(onCallRuns.id, deliveries.runId)).innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .where(and(
      eq(deliveries.organizationId, seed.organizationId), eq(deliveries.projectId, seed.projectId), eq(deliveries.userId, seed.userId!), eq(deliveries.method, seed.method),
      eq(deliveries.kind, "test"), eq(deliveries.status, "pending"), sql`${deliveries.retryAt} <= now()`, questionOpen(sql`${deliveries.runId}`),
    ))
    .orderBy(sreIncidents.severity, sreIncidents.incidentNumber).for("update", { of: deliveries, skipLocked: true });
  const order = rows.map((row) => row.id);
  if (!order.includes(seed.id)) return;
  const pages = await tx.update(deliveries).set({ attempts: sql`${deliveries.attempts} + 1`, retryAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
    .where(sql`${deliveries.id} = ANY(${uuids(order)})`).returning();
  return { pages: pages.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) };
}

/** The first message of the group that message `d` is in. */
const firstOf = (d: SQL) => sql`coalesce((SELECT t.joined_id FROM on_call_deliveries t WHERE t.id = ${d}.joined_id), ${d}.joined_id, ${d}.id)`;
/** A message to the admins that sounded in the last two minutes and still needs an answer: another one may be quiet for it. A phone that was sent one has `ring_at` until it was told of the answer: looking for that, also below, reads what is shown now and not all that was ever sent. */
const adminSounded = sql`(d.status = 'sent' AND d.sent_at > now() - ${WINDOW} AND d.severity IS NOT NULL AND ${runStillNeeded(sql`d.run_id`)}
  AND (d.joined_id IS NULL OR d.severity < (SELECT t.severity FROM on_call_deliveries t WHERE t.id = d.joined_id)))`;
const adminMessagesOf = (page: Person) => sql`d.organization_id = ${page.organizationId}::uuid AND d.project_id = ${page.projectId}::uuid AND d.user_id = ${page.userId}::uuid AND d.method = ${page.method} AND d.kind = 'fallback'`;
/** A message that an app is sending now, also one that is tried again. */
const goingOut = sql`(d.status = 'pending' AND d.retry_at > now() + make_interval(secs => ${LEASE_SECONDS - WAIT_SECONDS}))`;

/** Claims everything nobody acknowledged that is due for this admin, as one message. Soon after an alarm, one that is no more severe joins its notification without a sound. Soon after an email, it waits for others, so many incidents do not send one each: until two minutes after that email, or until one more severe goes out at once and takes it along. */
export async function claimAdminMessages(tx: Tx, seed: Delivery): Promise<Batch | undefined> {
  await lockPerson(tx, seed);
  const rows = await tx.select({ id: deliveries.id, runId: onCallRuns.id, severity: sreIncidents.severity }).from(deliveries).innerJoin(onCallRuns, eq(onCallRuns.id, deliveries.runId)).innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .where(and(
      eq(deliveries.organizationId, seed.organizationId), eq(deliveries.projectId, seed.projectId), eq(deliveries.userId, seed.userId!), eq(deliveries.method, seed.method),
      eq(deliveries.kind, "fallback"), eq(deliveries.status, "pending"), seed.method === "email" ? sql`(${deliveries.retryAt} <= now() OR ${deliveries.attempts} = 0)` : sql`${deliveries.retryAt} <= now()`, runStillNeeded(sql`${deliveries.runId}`),
    ))
    .orderBy(sreIncidents.severity, sreIncidents.incidentNumber, deliveries.id).for("update", { of: deliveries, skipLocked: true });
  const order = rows.map((row) => row.id);
  if (!order.includes(seed.id)) return;
  const these = sql`${deliveries.id} = ANY(${uuids(order)})`;
  let last: { id: string; first: string; severity: Severity; alarm: string | null } | undefined;
  if (seed.method === "push") {
    // Another app is sending the first one now: that may be the alarm.
    if ((await tx.execute(sql`SELECT 1 FROM on_call_deliveries d WHERE ${adminMessagesOf(seed)} AND ${goingOut}`)).length) return;
    [last] = await tx.execute<NonNullable<typeof last>>(sql`SELECT d.id, ${firstOf(sql`d`)} AS first, greatest(d.severity, i.severity) AS severity, CASE WHEN d.sent_at + make_interval(secs => ${ALARM_SECONDS}) > now() THEN (d.sent_at + make_interval(secs => ${ALARM_SECONDS}))::text END AS alarm
      FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id
      WHERE ${adminMessagesOf(seed)} AND d.ring_at IS NOT NULL AND ${adminSounded} AND d.run_id <> ALL(${uuids(rows.map((row) => row.runId))}) ORDER BY d.sent_at DESC, d.severity LIMIT 1`);
  }
  if (seed.method === "email") {
    // `until` is null while another app is sending one now. Written in the last hour, for the index: one tried for longer sends at worst one email more.
    const [told] = await tx.execute<{ until: string | null }>(sql`SELECT CASE WHEN bool_and(d.status = 'sent') THEN (max(d.sent_at) + ${WINDOW})::text END AS until
      FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id
      WHERE ${adminMessagesOf(seed)} AND d.created_at > now() - interval '1 hour' AND ${runStillNeeded(sql`d.run_id`)} AND (${goingOut} OR (d.status = 'sent' AND d.sent_at > now() - ${WINDOW}))
      HAVING min(greatest(d.severity, i.severity)) <= ${rows[0]!.severity}`);
    if (told?.until) await tx.update(deliveries).set({ retryAt: sql`${told.until}::timestamptz` }).where(these);
    if (told) return;
  }
  const joined = last !== undefined && rows[0]!.severity >= last.severity;
  if (joined && last!.alarm) {
    await tx.update(deliveries).set({ retryAt: sql`${last!.alarm}::timestamptz` }).where(these);
    return;
  }
  const pages = await tx.update(deliveries).set({
    attempts: sql`${deliveries.attempts} + 1`, retryAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})`, joinedId: joined ? last!.id : null,
    severity: sql`(SELECT i.severity FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id WHERE r.id = ${deliveries.runId})`,
  }).where(these).returning();
  return { pages: pages.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)), first: last?.first, joined };
}

/** What a message to an admin shows: the claimed ones and those its notification already shows, as long as nobody acknowledged them. Most severe first. */
export const openAdminMessages = (page: Person, first: string | undefined, claimed: Delivery[]): Promise<OpenPage[]> => db.execute<OpenPage>(sql`
  SELECT d.id, d.run_id AS "runId", i.id AS "incidentId", i.incident_number AS number, i.title, i.severity, p.name AS "projectName", false AS rings, false AS alarm, CASE WHEN ${adminSounded} THEN greatest(d.severity, i.severity) END AS "soundedAs"
  FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id JOIN projects p ON p.id = d.project_id
  WHERE ${adminMessagesOf(page)} AND ${runStillNeeded(sql`d.run_id`)} AND (d.status = 'pending' OR d.ring_at IS NOT NULL) AND (d.id IN (SELECT ${deliveries.id} FROM ${deliveries} WHERE ${or(...claimed.map((row) => ownClaim(row))) ?? sql`false`})
    OR (d.status = 'sent' AND ${firstOf(sql`d`)} = ${first ?? null}::uuid))
  ORDER BY i.severity, i.incident_number`);

/** Emails that joined another one go out now when its step, or their own, ended early: acknowledged, or escalated by hand. Also when the person passed that one on, or theirs is more severe by now. */
export const releaseEmails = () => db.execute(sql`UPDATE on_call_deliveries SET retry_at = now() WHERE id IN ${free(sql`SELECT e.id FROM on_call_deliveries e
  WHERE e.kind = 'page' AND e.method = 'email' AND e.status = 'pending' AND e.attempts = 0 AND e.joined_id IS NOT NULL AND e.retry_at > now()
    AND (EXISTS (SELECT 1 FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id WHERE d.id IN (e.id, e.joined_id) AND NOT (${stepWaits} AND ${runStillNeeded(sql`d.run_id`)}))
      OR EXISTS (SELECT 1 FROM on_call_deliveries m JOIN on_call_runs r ON r.id = m.run_id JOIN sre_incidents i ON i.id = r.incident_id WHERE m.id = e.joined_id
        AND (${passedOn(sql`m.run_id`, sql`m.user_id`, sql`m.created_at`)} OR ${soundedAs} > (SELECT ei.severity FROM on_call_runs er JOIN sre_incidents ei ON ei.id = er.incident_id WHERE er.id = e.run_id))))`, sql`x.status = 'pending' AND x.attempts = 0`)}`);

/** Which page each one of a message went out with: the first one sounded for the others. */
export const joinedTo = (batch: Batch, page: Delivery, first: Delivery) =>
  batch.joined ? page.joinedId : page === first ? (batch.first ?? null) : first.id;

/** After a message went out, or did not: pages that waited for it are looked at now, and its group keeps one ring a minute. */
export async function afterSend(batch: Batch, sent: boolean): Promise<void> {
  const [page] = batch.pages;
  await db.transaction(async (tx) => {
    await lockPerson(tx, page!);
    await tx.execute(sql`UPDATE on_call_deliveries SET retry_at = now() WHERE id IN ${free(sql`SELECT d.id FROM on_call_deliveries d
      WHERE d.organization_id = ${page!.organizationId}::uuid AND d.project_id = ${page!.projectId}::uuid AND d.user_id = ${page!.userId}::uuid AND d.method = ${page!.method} AND d.kind = 'page'`,
      sql`x.status = 'pending' AND x.attempts = 0 AND x.joined_id IS NULL AND x.retry_at > now()`)}`);
    if (page!.method !== "push" || !sent) return;
    if (!batch.quiet) return void (await tx.execute(sql`UPDATE on_call_deliveries SET ring_at = ${ringAgainAt}
      WHERE id IN ${free(sql`WITH ${grouped(page!, page!.method)} SELECT m.id FROM mine m WHERE m.root = ${groupOf(batch)}::uuid`, sql`x.ring_at < 'infinity'`)}`));
    // They ring with the others, not a minute after they joined.
    await tx.execute(sql`WITH ${grouped(page!, page!.method)} UPDATE on_call_deliveries x
      SET ring_at = least(x.ring_at, (SELECT min(g.ring_at) FROM mine g WHERE g.root = ${groupOf(batch)}::uuid AND g.ring_at > now()))
      WHERE x.id = ANY(${uuids(batch.pages.map(({ id }) => id))}) AND x.ring_at < 'infinity'`);
  });
}

/** Rings the group of this page once, for all its pages whose step still lasts. Undefined when another app just did, or while a message of the group is going out: that one may be the ring, or arrive later and cut it off. */
export async function claimGroupRing(tx: Tx, seed: Delivery): Promise<{ pages: Delivery[]; root: string } | undefined> {
  await lockPerson(tx, seed);
  const [group] = await tx.execute<{ root: string }>(sql`WITH ${grouped(seed, seed.method)} SELECT root FROM mine WHERE id = ${seed.id}::uuid AND ring_at <= now()
    AND NOT EXISTS (SELECT 1 FROM mine f WHERE f.root = mine.root AND f.status = 'pending' AND f.retry_at > now() + make_interval(secs => ${LEASE_SECONDS - WAIT_SECONDS}))`);
  if (!group) return;
  const pages = await tx.update(deliveries).set({ ringAt: ringAgainAt }).where(sql`${deliveries.id} IN ${free(
    sql`WITH ${grouped(seed, seed.method)} SELECT m.id FROM mine m JOIN on_call_deliveries d ON d.id = m.id JOIN on_call_runs r ON r.id = m.run_id WHERE m.root = ${group.root}::uuid AND ${stepWaits} AND ${runStillNeeded(sql`m.run_id`)}`,
    sql`x.ring_at < 'infinity'`)}`).returning();
  return pages.length ? { pages, root: group.root } : undefined;
}

/** Everything the person's phones still show and nobody has to answer any more, one page per notification. Told once: missing it leaves an old alert, never a sound. Not while the alarm still sounds for others of the group. */
export async function claimHandledPages(tx: Tx, seed: Delivery): Promise<{ page: Delivery; root: string }[]> {
  await lockPerson(tx, seed);
  const done = await tx.update(deliveries).set({ ringAt: null }).where(sql`${deliveries.id} IN ${free(
    sql`WITH ${grouped(seed, seed.method, sql`d.ring_at IS NOT NULL`)},
      -- Read once. For each row it takes so long to plan that every other sender waits for this person.
      unanswered AS MATERIALIZED (SELECT ${firstOf(sql`q`)} AS first FROM on_call_deliveries q WHERE q.organization_id = ${seed.organizationId}::uuid AND q.project_id = ${seed.projectId}::uuid AND q.user_id = ${seed.userId}::uuid
        AND q.kind IN ('test', 'fallback') AND q.ring_at IS NOT NULL AND ${messageNeeded(sql`q.kind`, sql`q.run_id`)})
    SELECT d.id FROM on_call_deliveries d WHERE d.organization_id = ${seed.organizationId}::uuid AND d.project_id = ${seed.projectId}::uuid AND d.user_id IS NOT DISTINCT FROM ${seed.userId}::uuid
      AND d.ring_at IS NOT NULL AND NOT ${messageNeeded(sql`d.kind`, sql`d.run_id`)}
      -- One question, or one message to an admin, can be about several incidents. It stays until all have an answer.
      AND NOT (d.kind IN ('test', 'fallback') AND ${firstOf(sql`d`)} IN (SELECT first FROM unanswered))
      AND NOT EXISTS (SELECT 1 FROM mine m JOIN mine g ON g.root = m.root WHERE m.id = d.id AND g.ring_at < 'infinity' AND ${alarmEnds(sql`g.ring_at`)} > now() AND ${runStillNeeded(sql`g.run_id`)})`,
    sql`x.ring_at IS NOT NULL`)}`).returning();
  if (!done.length) return [];
  const roots = await tx.execute<{ id: string; root: string }>(sql`SELECT DISTINCT ON (root) id, root FROM (
    SELECT d.id, d.run_id, d.created_at, CASE WHEN d.kind IN ('test', 'fallback') THEN coalesce(o.id, d.id) ELSE coalesce(o.run_id, CASE WHEN d.kind = 'page' AND d.position IS NULL THEN d.id ELSE d.run_id END) END AS root
    FROM on_call_deliveries d LEFT JOIN on_call_deliveries t ON t.id = d.joined_id LEFT JOIN on_call_deliveries o ON o.id = coalesce(t.joined_id, d.joined_id)
    WHERE d.id = ANY(${uuids(done.map((page) => page.id))})) page
    ORDER BY root, root IN (id, run_id) DESC, created_at DESC`);
  return roots.map(({ id, root }) => ({ page: done.find((page) => page.id === id)!, root }));
}

export type OpenPage = { id: string; runId: string; incidentId: string; number: number; title: string; severity: Severity; projectName: string; /** Its step still lasts. */ rings: boolean; /** Set when it sounded and still may speak for others: how severe it was. */ soundedAs: Severity | null; /** The alarm sounds for it now or will in a moment: a quiet message would cut it off. */ alarm: boolean | null };

/** The one rule: a page is quiet only while another one of its group, at least as severe, sounded for this person and still does. `open` are the pages that need them at this moment. */
export const mayJoin = (batch: Batch, open: OpenPage[]) => Boolean(batch.joined) && open.some(({ soundedAs }) => soundedAs !== null
  && open.every((row) => !batch.pages.some((page) => page.id === row.id) || row.severity >= soundedAs));

/** What a message shows: the claimed pages and those of their group that still need this person, most severe first. */
export function openPages(page: Person, root: string | undefined, claimed: Delivery[] = []): Promise<OpenPage[]> {
  return db.execute<OpenPage>(sql`WITH ${grouped(page, page.method)}
    SELECT d.id, d.run_id AS "runId", i.id AS "incidentId", i.incident_number AS number, i.title, i.severity, p.name AS "projectName", ${stepStillRuns} AS rings,
      CASE WHEN ${sounding(page.method)} THEN ${soundedAs} END AS "soundedAs",
      (${stepWaits} AND d.ring_at < 'infinity' AND (d.ring_at <= now() + interval '5 seconds' OR ${alarmEnds(sql`d.ring_at`)} > now())) AS alarm
    FROM mine m JOIN on_call_deliveries d ON d.id = m.id JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id JOIN projects p ON p.id = d.project_id
    WHERE i.project_id = d.project_id AND ${runStillNeeded(sql`d.run_id`)} AND (
      (d.id IN (SELECT ${deliveries.id} FROM ${deliveries} WHERE ${or(...claimed.map((page) => ownClaim(page))) ?? sql`false`}) AND (d.method <> 'push' OR ((d.ring_at IS NULL OR d.ring_at < 'infinity') AND ${stepStillRuns})))
      OR (${root ?? null}::uuid = m.root AND d.method = 'push' AND d.ring_at < 'infinity'))
    ORDER BY i.severity, i.incident_number, d.created_at DESC`);
}

const thisRound = (id: SQL) => sql`EXISTS (SELECT 1 FROM on_call_deliveries td JOIN on_call_runs tr ON tr.id = td.run_id WHERE td.id = ${id} AND (td.position IS NULL OR td.position >= tr.first_position))`;

export type OtherIncident = { id: string; /** Acknowledge this one, not a later outage. */ runId: string; number: number; title: string };

/** Other incidents this person was paged for together with this one and that still need an answer from them: not one they passed on. */
export async function otherIncidents(person: Omit<Person, "method">, runId: string): Promise<OtherIncident[]> {
  const rows = await db.execute<OtherIncident>(sql`WITH ${grouped(person)}
    SELECT i.id, run.id AS "runId", i.incident_number AS number, i.title FROM on_call_runs run JOIN sre_incidents i ON i.id = run.incident_id
    WHERE run.id <> ${runId}::uuid AND ${runStillNeeded(sql`run.id`)} AND NOT ${passedOnNow(sql`run.id`, sql`${person.userId}::uuid`)} AND run.id IN (SELECT o.run_id FROM mine o JOIN mine g ON g.root = o.root AND g.method = o.method
      -- Paging can begin again and then reach others: a page of an earlier round groups nothing any more, and a group that began in one is not the group of the new round.
      WHERE g.run_id = ${runId}::uuid AND ${thisRound(sql`o.id`)} AND ${thisRound(sql`g.id`)} AND (o.first = g.first OR (${thisRound(sql`o.first`)} AND ${thisRound(sql`g.first`)})) AND o.status IN ('pending', 'sent', 'failed') AND (o.ring_at IS NULL OR o.ring_at < 'infinity'))
    ORDER BY i.severity, i.incident_number LIMIT 49`);
  return [...rows];
}
