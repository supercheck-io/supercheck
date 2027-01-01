/** Schedules, cover, escalation policies and the page log. Shared by the pages, the API and MCP: each call checks permission and scope itself.
 * Schedules belong to the organization; policies, their severities and the page log to a project. */
import { and, asc, count, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";

import {
  escalationPolicies, invitation, notificationPolicies, notificationProviders, onCallDeliveries, onCallOverrides, onCallRuns, onCallScheduleMembers, onCallSchedules,
  member, organization, projectMembers, projects, sreIncidents, sreServices, user, type AskAgainMinutes, type EscalationStep,
} from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { isValidTimeZone } from "@/lib/maintenance/occurrence";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { notInDeletedProject } from "@/lib/middleware/plan-limit-lock";
import { usersWithPhone } from "@/lib/mobile/push-page";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { ORG_WIDE_ROLES } from "@/lib/sre/incident-lifecycle";
import { resolveIncidentResources } from "@/lib/sre/incident-resources";
import { HOLD_EXPIRED_REASON } from "@/lib/sre/incident-notification-event";
import { lapsedWriteBlock, type SubscriptionRequiredResult } from "@/lib/sre/lapsed-org-gate";
import { isPagingWebhook, listPolicyProviders } from "@/lib/sre/notification-policy";
import { findServiceForSource } from "@/lib/sre/source-service";
import { checkOnCallTestRateLimit, checkOnCallWriteRateLimit } from "@/lib/sre/sre-rate-limiter";
import type { StatusPageIncidentActor as OnCallActor } from "@/lib/status-page-incident-core";
import { db } from "@/utils/db";

import { escalateRun, passRun, type ShownPaging } from "./engine";
import { isUpdate, quietUntil } from "./flapping";
import { loadRotation, onlyPerson, pagedThisRound, roundsOver, scheduleTarget } from "./load-rotation";
import { otherIncidents, type OtherIncident } from "./page-group";
import { monthlyCallLimit, onCallLimit, type OnCallLimit } from "./plan";
import { canRespond, listResponders, messagesTo, pageablePeople, pageablePerson, usersWithCallNumber } from "./people";
import { callsConfigured } from "./phone-provider";
import { anchorFor, calendarShifts, handoversBetween, onCallAt, ONE_PERSON_ROUNDS, shiftsBetween, type Rotation, type Shift } from "./rotation";
import { projectsUsing } from "./schedule-use";
import { lockOrganization, watchShifts } from "./shift-changes";
import { answerBy, isQuestion, questionOpen } from "./still-needed";
import { againReason } from "./still-working";
import { whoIsPaged, whyNotPaged, type NotPaged, type WhoIsPaged } from "./who-is-paged";

export type { OnCallActor };

export const MAX_SCHEDULES = 50;
export const MAX_POLICIES = 50;
export const MAX_UPCOMING_COVERS = 100;
const DAY = 86_400_000;

export type OnCallResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: "invalid" | "forbidden" | "not_found" | "conflict"; error: string }
  | { ok: false; code: "rate_limited"; error: string; retryAfterSeconds: number }
  | SubscriptionRequiredResult;
type Failure = Extract<OnCallResult<object>, { ok: false }>;
const fail = (code: "invalid" | "forbidden" | "not_found" | "conflict", error: string) => ({ ok: false, code, error }) as const;

const uuid = z.string().guid().transform((value) => value.toLowerCase());
const name = z.string().trim().min(1, "Name is required").max(100, "Name must be at most 100 characters");
const unique = (ids: string[]) => new Set(ids).size === ids.length;

const scheduleFields = {
  name,
  timezone: z.string().trim().min(1).max(64).refine((zone) => isValidTimeZone(zone) && !/^[+-]/.test(zone), "Unknown time zone. Use a name such as Europe/Berlin"),
  rotation: z.enum(["daily", "weekly"]),
  handoffTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM"),
  /** Weekly only: 0 is Sunday. */
  handoffWeekday: z.number().int().min(0).max(6).nullish(),
  memberIds: z.array(uuid).min(1, "Add at least one person").max(50).refine(unique, "List each person once"),
};
export const scheduleInputSchema = z.strictObject(scheduleFields);
export const scheduleUpdateSchema = z.strictObject(scheduleFields).partial();
export const coverInputSchema = z.strictObject({ userId: uuid, startsAt: z.coerce.date(), endsAt: z.coerce.date() })
  .refine((cover) => cover.endsAt > cover.startsAt, "Cover must end after it starts")
  .refine((cover) => cover.endsAt.getTime() - cover.startsAt.getTime() <= 366 * DAY, "Cover can last at most a year");

/** The shift a form was opened from, so that it never replaces one it did not show. An older app sends none. `userId` empty: nobody was on call. */
export const shownShiftSchema = z.object({ shownUserId: z.union([z.literal("").transform(() => null), uuid]), shownCoverId: z.union([z.literal("").transform(() => null), uuid]).optional(), shownFrom: z.coerce.date(), shownTo: z.coerce.date() });

export const calendarRangeSchema = z.object({ from: z.coerce.date(), to: z.coerce.date() })
  .refine(({ from, to }) => to > from && to.getTime() - from.getTime() <= 62 * DAY, "Ask for at most 62 days, with the end after the start")
  .refine(({ from }) => Math.abs(from.getTime() - Date.now()) <= 2 * 366 * DAY, "Ask for a time within two years of today");

const waitMinutes = z.number().int().min(1, "Wait at least 1 minute").max(1440, "Wait at most 24 hours");
const step = z.strictObject({
  targetType: z.enum(["schedule", "user", "channel"]),
  targetId: uuid,
  waitMinutes,
  next: z.literal(true).optional(),
});
/** "Next in turn" means something only once the same schedule was paged. */
const nextHasFirst = (steps: EscalationStep[]) => steps.every((s, i) => !s.next || (s.targetType === "schedule" && steps.slice(0, i).some((before) => before.targetId === s.targetId && !before.next)));
const policyFields = {
  name,
  steps: z.array(step).min(1, "Add at least one step").max(5, "A policy has at most 5 steps").refine(nextHasFirst, "The next person in turn can only be paged after a step that pages whoever is on call in the same schedule"),
  repeatCount: z.number().int().min(0).max(5),
  /** Null: never. */
  askAgainMinutes: z.literal([30, 60, 120, 240], "Choose 30, 60, 120 or 240 minutes, or null").nullable(),
  /** Phone people who do not answer a page. */
  callUnanswered: z.boolean(),
  /** Use it for every incident of the project that has no policy of its own through its service. */
  wholeProject: z.boolean(),
  serviceIds: z.array(uuid).max(500).refine(unique, "List each service once"),
};
export const policyInputSchema = z.strictObject({ ...policyFields, repeatCount: policyFields.repeatCount.default(1), askAgainMinutes: policyFields.askAgainMinutes.default(60), callUnanswered: policyFields.callUnanswered.default(false), wholeProject: policyFields.wholeProject.default(false), serviceIds: policyFields.serviceIds.default([]) });
/** `keepCurrent`: with `wholeProject`, refuse instead of replacing another policy that already covers the project. */
export const policyUpdateSchema = z.strictObject({ ...policyFields, keepCurrent: z.boolean() }).partial();
/** The short form: one schedule, and a policy that uses it for the whole project. */
export const setUpInputSchema = z.strictObject({ ...scheduleFields, waitMinutes }).omit({ name: true });
const severities = z.array(z.enum(["sev1", "sev2", "sev3", "sev4"])).min(1, "Pick at least one severity").max(4).refine(unique, "List each severity once");
/** Null goes back to the default. */
export const settingsSchema = z.strictObject({ severities: severities.nullable() });

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "select">;
type Person = { id: string; name: string; /** Only in answers to the web pages: see `addPictures`. */ image?: string };
type ScheduleRow = typeof onCallSchedules.$inferSelect;
type PolicyRow = typeof escalationPolicies.$inferSelect;

export type ShiftView = { person: Person; startsAt: Date; endsAt: Date; cover: boolean; coverId: string | null };
export type ScheduleView = {
  id: string; name: string; timezone: string; rotation: "daily" | "weekly"; handoffTime: string; handoffWeekday: number | null;
  members: Person[];
  covers: Array<{ id: string; person: Person; startsAt: Date; endsAt: Date }>;
  /** Still listed or covering, but no longer able to work on incidents in any project. Someone else is on call in their turn. */
  unavailable: Person[];
  /** On the schedule without the app on a phone, so an email is all they get: everyone on a server where the app is turned off. */
  noPhone: Person[];
  /** Those with the app on a phone that silent mode or Do Not Disturb can still mute. */
  quietPhone: Person[];
  /** Projects with a policy that pages this schedule, of those the caller can see. `skipped` cannot work on that project's incidents, so its pages go to the next person. */
  usedBy: Array<Person & { skipped: Person[] }>;
  /** Projects the caller cannot see use it too. */
  usedByOthers: boolean;
  canCover: boolean;
  onCallNow: ShiftView | null;
  next: ShiftView | null;
  /** The next 30 days on a single schedule, the next 15 in the list. */
  shifts?: ShiftView[];
  /** What follows the last of `shifts`, only where it is asked for. Null when nobody does. */
  afterShifts?: ShiftView | null;
};
/** `person` is null while nobody is on call. */
export type CalendarShiftView = { person: Person | null; startsAt: Date; endsAt: Date; coverId: string | null; coveringFor: Person[] };
export type PolicyView = {
  id: string; name: string; repeatCount: number; askAgainMinutes: AskAgainMinutes | null; callUnanswered: boolean; wholeProject: boolean;
  steps: Array<EscalationStep & { targetName: string | null }>;
  services: Array<{ id: string; name: string }>;
  /** Only while one person is all there is to page in turn: how many times the steps run at most, whatever `repeatCount` is. */
  onePersonRounds?: number;
};

/** Schedules reach every project, so only owners and admins change them. */
export const canManageSchedules = (actor: OnCallActor) => checkPermissionWithContext("sre_incident", "configure", actor) && checkPermissionWithContext("organization", "update", actor);

/** Reads need `view`; cover and moving a page on need `update`; policies and settings need `configure`. `organization`: owners and admins only. */
async function gate(actor: OnCallActor, action: "view" | "update" | "configure", options: { paid?: boolean; organization?: boolean } = {}): Promise<Failure | null> {
  if (!checkPermissionWithContext("sre_incident", action, actor)) return fail("forbidden", "Insufficient permissions for on-call");
  if (options.organization && !canManageSchedules(actor)) return fail("forbidden", "Only organization owners and admins can change on-call schedules");
  if (action === "view") return null;
  if (options.paid !== false) {
    const lapsed = await lapsedWriteBlock(actor.organizationId);
    if (lapsed) return lapsed;
  }
  return limited(await checkOnCallWriteRateLimit(actor.userId), "Too many on-call changes. Try again shortly.");
}

function limited(limit: { allowed: boolean; resetTime?: number }, error: string): Failure | null {
  if (limit.allowed) return null;
  return { ok: false, code: "rate_limited", error, retryAfterSeconds: limit.resetTime ? Math.max(1, Math.ceil((limit.resetTime - Date.now()) / 1000)) : 60 };
}

const invalid = (error: z.ZodError) => fail("invalid", error.issues[0]?.message ?? "Invalid request");

function audit(actor: OnCallActor, action: string, resource: string, resourceId: string, metadata: Record<string, unknown> = {}) {
  return logAuditEvent({ userId: actor.userId, organizationId: actor.organizationId, action, resource, resourceId, metadata: { projectId: actor.project.id, ...metadata }, success: true });
}

const scopeOf = (actor: OnCallActor) => ({ organizationId: actor.organizationId, projectId: actor.project.id });
/** The whole organization: a policy of any project can use a schedule that is being deleted. */
const lockOnCall = (tx: Tx, actor: OnCallActor) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`on-call:${actor.organizationId}`}))`);

const scopedSchedule = (actor: OnCallActor, id: string) => and(eq(onCallSchedules.id, id), eq(onCallSchedules.organizationId, actor.organizationId));
const scopedPolicy = (actor: OnCallActor, id: string) => and(eq(escalationPolicies.id, id), eq(escalationPolicies.organizationId, actor.organizationId), eq(escalationPolicies.projectId, actor.project.id));

/** `projectId` null: anyone who can work on incidents in some project may be on a schedule. */
async function unknownPerson(actor: OnCallActor, projectId: string | null, ids: string[], executor: Executor) {
  const allowed = new Set((await pageablePeople(actor.organizationId, projectId, ids, executor)).map((person) => person.id));
  return ids.some((id) => !allowed.has(id)) ? fail("invalid", projectId ? "Everyone paged must be able to work on this project's incidents" : "Everyone on call must be able to work on incidents in at least one project") : null;
}

const scheduleScope = (actor: OnCallActor) => ({ organizationId: actor.organizationId, projectId: null });

/** Projects the caller may know about: all for owners, admins and organization-wide viewers, else their own. */
async function visibleProjects(actor: OnCallActor): Promise<(id: string) => boolean> {
  if (checkPermissionWithContext("organization", "update", actor)) return () => true;
  const rows = await db.select({ role: member.role, projectId: projectMembers.projectId }).from(member)
    .leftJoin(projectMembers, eq(projectMembers.userId, member.userId))
    .where(and(eq(member.organizationId, actor.organizationId), eq(member.userId, actor.userId)));
  if (rows.some((row) => [...ORG_WIDE_ROLES, "project_viewer"].includes(row.role))) return () => true;
  const own = new Set([actor.project.id, ...rows.map((row) => row.projectId)]);
  return (id) => own.has(id);
}

/** What `toScheduleView` needs to know about other tables, read once for a whole list. */
async function scheduleContext(actor: OnCallActor, scheduleIds: string[]) {
  const [uses, visible, responders] = await Promise.all([projectsUsing(actor.organizationId, scheduleIds), visibleProjects(actor), listResponders(actor.organizationId)]);
  return { actor, uses, visible, responders: new Map(responders.map((person) => [person.id, person])) };
}
type ScheduleContext = Awaited<ReturnType<typeof scheduleContext>>;

async function names(ids: Iterable<string>): Promise<Map<string, string>> {
  const list = [...new Set(ids)];
  if (!list.length) return new Map();
  const rows = await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, list));
  return new Map(rows.map((row) => [row.id, row.name]));
}

type ShiftOptions = { /** Adds the shifts that start within this many days. */ days?: number; after?: boolean };

async function toScheduleView(row: ScheduleRow, { days, after }: ShiftOptions, context: ScheduleContext, now = new Date()): Promise<ScheduleView> {
  const { actor, visible, responders } = context;
  const uses = context.uses.filter((use) => use.scheduleId === row.id);
  const rotation = (await loadRotation(scheduleScope(actor), row.id, now)) ?? { timezone: row.timezone, rotation: row.rotation, handoffTime: row.handoffTime.slice(0, 5), anchorDate: row.anchorDate, memberIds: [], overrides: [] };
  const covers = await db.select().from(onCallOverrides).where(and(eq(onCallOverrides.scheduleId, row.id), gt(onCallOverrides.endsAt, now))).orderBy(asc(onCallOverrides.startsAt));
  const everyone = [...new Set([...rotation.memberIds, ...covers.map((cover) => cover.userId)])];
  const [phones, awake] = await Promise.all([usersWithPhone(everyone), usersWithPhone(everyone, { wakes: true })]);
  const people = await names([...rotation.memberIds, ...covers.map((cover) => cover.userId)]);
  const person = (id: string): Person => ({ id, name: people.get(id) ?? "Unknown" });
  const view = (shift: Shift): ShiftView => ({ person: person(shift.userId), startsAt: shift.startsAt, endsAt: shift.endsAt, cover: shift.override, coverId: shift.coverId ?? null });
  // 30 days even when fewer are sent: the next shift can be that far away.
  const shifts = shiftsBetween(rotation, now, new Date(now.getTime() + 30 * DAY)).map(view);
  const last = shifts.at(-1);
  const following = after && last ? onCallAt(rotation, last.endsAt) : null;
  const current = onCallAt(rotation, now) ? shifts[0]! : null;
  return {
    id: row.id, name: row.name, timezone: row.timezone, rotation: row.rotation, handoffTime: rotation.handoffTime,
    handoffWeekday: row.rotation === "weekly" ? new Date(`${row.anchorDate}T00:00:00Z`).getUTCDay() : null,
    members: rotation.memberIds.map(person),
    covers: covers.map((cover) => ({ id: cover.id, person: person(cover.userId), startsAt: cover.startsAt, endsAt: cover.endsAt })),
    unavailable: everyone.filter((id) => rotation.unavailable?.has(id)).map(person),
    noPhone: everyone.filter((id) => !phones.has(id) && !rotation.unavailable?.has(id)).map(person),
    quietPhone: everyone.filter((id) => phones.has(id) && !awake.has(id) && !rotation.unavailable?.has(id)).map(person),
    usedBy: uses.filter((use) => visible(use.id)).map((use) => ({
      id: use.id, name: use.name,
      skipped: everyone.filter((id) => { const found = responders.get(id); return found && !canRespond(found, use.id); }).map(person),
    })),
    usedByOthers: uses.some((use) => !visible(use.id)),
    canCover: checkPermissionWithContext("sre_incident", "update", actor) && (canManageSchedules(actor) || uses.some((use) => use.id === actor.project.id)),
    onCallNow: current,
    next: shifts[current ? 1 : 0] ?? null,
    ...(days ? { shifts: shifts.filter((shift) => shift.startsAt.getTime() < now.getTime() + days * DAY) } : {}),
    ...(after ? { afterShifts: following && view(following) } : {}),
  };
}

const scheduleDetail = async (actor: OnCallActor, row: ScheduleRow) => toScheduleView(row, { days: 30 }, await scheduleContext(actor, [row.id]));

export async function listSchedules(actor: OnCallActor, options: ShiftOptions = {}): Promise<OnCallResult<{ schedules: ScheduleView[] }>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const rows = await db.select().from(onCallSchedules).where(eq(onCallSchedules.organizationId, actor.organizationId)).orderBy(asc(onCallSchedules.name)).limit(MAX_SCHEDULES);
  const context = await scheduleContext(actor, rows.map((row) => row.id));
  const schedules: ScheduleView[] = [];
  // One at a time: a long list must not take the database connections that paging needs.
  for (const row of rows) schedules.push(await toScheduleView(row, options, context));
  return { ok: true, schedules };
}

export async function getSchedule(actor: OnCallActor, id: string): Promise<OnCallResult<{ schedule: ScheduleView }>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const [row] = await db.select().from(onCallSchedules).where(scopedSchedule(actor, id)).limit(1);
  return row ? { ok: true, schedule: await scheduleDetail(actor, row) } : fail("not_found", "Schedule not found");
}

/** Who is on call through a range of days. The past is worked out from today's rotation, so it can differ from who was really paged. */
export async function scheduleCalendar(actor: OnCallActor, id: string, range: unknown): Promise<OnCallResult<{ shifts: CalendarShiftView[]; handovers: Date[] }>> {
  const parsed = calendarRangeSchema.safeParse(range);
  if (!parsed.success) return invalid(parsed.error);
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const rotation = await loadRotation(scheduleScope(actor), id, parsed.data.from);
  if (!rotation) return fail("not_found", "Schedule not found");
  const shifts = calendarShifts(rotation, parsed.data.from, parsed.data.to);
  const people = await names(shifts.flatMap((shift) => [...(shift.userId ? [shift.userId] : []), ...shift.coveringFor]));
  const person = (userId: string): Person => ({ id: userId, name: people.get(userId) ?? "Unknown" });
  return { ok: true, handovers: handoversBetween(rotation, parsed.data.from, parsed.data.to), shifts: shifts.map(({ userId, coveringFor, ...shift }) => ({ ...shift, person: userId ? person(userId) : null, coveringFor: coveringFor.map(person) })) };
}

/** A unique index broken by a second save with the same name, wherever drizzle put the Postgres error. */
const isDuplicate = (error: unknown): boolean => {
  const e = error as { code?: string; cause?: unknown } | null | undefined;
  return Boolean(e) && (e!.code === "23505" || isDuplicate(e!.cause));
};

async function saved<T extends object>(work: () => Promise<OnCallResult<T>>, what: string): Promise<OnCallResult<T>> {
  try {
    return await work();
  } catch (error) {
    if (isDuplicate(error)) return fail("conflict", `${what} with that name already exists`);
    throw error;
  }
}

const weekdayError = (input: { rotation: string; handoffWeekday?: number | null }) =>
  input.rotation === "weekly" && (input.handoffWeekday === null || input.handoffWeekday === undefined) ? fail("invalid", "Pick the weekday a weekly rotation changes") : null;
const dailyError = (rotation: string, handoffWeekday: number | null | undefined) => (rotation === "daily" && typeof handoffWeekday === "number" ? fail("invalid", "A daily rotation changes every day and has no weekday") : null);

const setMembers = async (tx: Tx, scheduleId: string, memberIds: string[]) => {
  await tx.delete(onCallScheduleMembers).where(eq(onCallScheduleMembers.scheduleId, scheduleId));
  await tx.insert(onCallScheduleMembers).values(memberIds.map((userId, position) => ({ scheduleId, userId, position })));
};

const handoffError = (input: { rotation: string; handoffWeekday?: number | null }) => weekdayError(input) ?? dailyError(input.rotation, input.handoffWeekday);

/** `projectId` null: people of any project. Throws `Refused`. */
async function insertSchedule(tx: Tx, actor: OnCallActor, { memberIds, handoffWeekday, ...fields }: z.output<typeof scheduleInputSchema>, limit: OnCallLimit | null, projectId: string | null): Promise<ScheduleRow> {
  const [total] = await tx.select({ n: count() }).from(onCallSchedules).where(eq(onCallSchedules.organizationId, actor.organizationId));
  if (limit && total!.n >= limit.max) orRefuse({ ok: false, code: "subscription_required", error: limit.error });
  if (total!.n >= MAX_SCHEDULES) orRefuse(fail("conflict", `An organization can have at most ${MAX_SCHEDULES} schedules`));
  orRefuse(await unknownPerson(actor, projectId, memberIds, tx));
  const [row] = await tx.insert(onCallSchedules).values({ organizationId: actor.organizationId, ...fields, anchorDate: anchorFor({ ...fields, memberIds, handoffWeekday }, null, new Date()) }).returning();
  await setMembers(tx, row!.id, memberIds);
  return row!;
}

export async function createSchedule(actor: OnCallActor, input: unknown): Promise<OnCallResult<{ schedule: ScheduleView }>> {
  const parsed = scheduleInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const refused = handoffError(parsed.data) ?? (await gate(actor, "configure", { organization: true }));
  if (refused) return refused;
  const limit = await onCallLimit(actor.organizationId, "schedule");
  return refusable(async (): Promise<OnCallResult<{ schedule: ScheduleView }>> => {
    const row = await db.transaction(async (tx) => {
      await lockOrganization(tx, actor.organizationId, parsed.data.memberIds);
      await lockOnCall(tx, actor);
      return insertSchedule(tx, actor, parsed.data, limit, null);
    });
    await audit(actor, "on_call_schedule_created", "on_call_schedule", row.id, { name: row.name });
    return { ok: true, schedule: await scheduleDetail(actor, row) };
  }, "A schedule");
}

export async function updateSchedule(actor: OnCallActor, id: string, input: unknown): Promise<OnCallResult<{ schedule: ScheduleView }>> {
  const parsed = scheduleUpdateSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const refused = await gate(actor, "configure", { organization: true });
  if (refused) return refused;
  return saved(async (): Promise<OnCallResult<{ schedule: ScheduleView }>> => {
    const result = await db.transaction(async (tx) => {
      await lockOrganization(tx, actor.organizationId, parsed.data.memberIds);
      const [row] = await tx.select().from(onCallSchedules).where(scopedSchedule(actor, id)).for("update");
      if (!row) return fail("not_found", "Schedule not found");
      const now = new Date();
      const before = (await loadRotation(scheduleScope(actor), id, now, tx)) as Rotation;
      const storedWeekday = row.rotation === "weekly" ? new Date(`${row.anchorDate}T00:00:00Z`).getUTCDay() : null;
      const next = {
        name: parsed.data.name ?? row.name,
        timezone: parsed.data.timezone ?? row.timezone,
        rotation: parsed.data.rotation ?? row.rotation,
        handoffTime: parsed.data.handoffTime ?? before.handoffTime,
        handoffWeekday: parsed.data.handoffWeekday ?? storedWeekday,
        memberIds: parsed.data.memberIds ?? before.memberIds,
      };
      const weekday = weekdayError(next) ?? dailyError(next.rotation, parsed.data.handoffWeekday);
      if (weekday) return weekday;
      // Only new people: someone who has lost access since must not block an unrelated change, and is skipped when paging.
      const unknown = await unknownPerson(actor, null, next.memberIds.filter((userId) => !before.memberIds.includes(userId)), tx);
      if (unknown) return unknown;
      const tellShifts = await watchShifts(tx, row, actor.userId, now);
      const timing = ["timezone", "rotation", "handoffTime", "handoffWeekday", "memberIds"].some((key) => key in parsed.data);
      const { memberIds, handoffWeekday: _weekday, ...fields } = next;
      const [updated] = await tx.update(onCallSchedules)
        .set({ ...fields, ...(timing ? { anchorDate: anchorFor(next, before.memberIds.length ? before : null, now), nextCheckAt: sql`now()` } : {}), updatedAt: now })
        .where(eq(onCallSchedules.id, id)).returning();
      if (parsed.data.memberIds) await setMembers(tx, id, memberIds);
      if (timing) await tellShifts(now);
      return updated!;
    });
    if ("ok" in result) return result;
    await audit(actor, "on_call_schedule_updated", "on_call_schedule", id, { fields: Object.keys(parsed.data) });
    return { ok: true, schedule: await scheduleDetail(actor, result) };
  }, "A schedule");
}

export async function deleteSchedule(actor: OnCallActor, id: string): Promise<OnCallResult<object>> {
  const refused = await gate(actor, "configure", { paid: false, organization: true });
  if (refused) return refused;
  const result = await db.transaction(async (tx) => {
    // Waits for a policy save that is adding this schedule, and makes a later one miss it.
    await lockOnCall(tx, actor);
    const [row] = await tx.select({ name: onCallSchedules.name }).from(onCallSchedules).where(scopedSchedule(actor, id)).for("update");
    if (!row) return fail("not_found", "Schedule not found");
    // Any project's, also a deleted one: it can be restored.
    const [used] = await tx.select({ name: escalationPolicies.name, project: projects.name, deleted: sql<boolean>`${projects.status} = 'deleted'` }).from(escalationPolicies).innerJoin(projects, eq(projects.id, escalationPolicies.projectId))
      .where(and(eq(escalationPolicies.organizationId, actor.organizationId), sql`${escalationPolicies.steps} @> ${JSON.stringify([{ targetType: "schedule", targetId: id }])}::text::jsonb`)).orderBy(sql`${projects.status} = 'deleted'`).limit(1);
    if (used) return fail("conflict", `The escalation policy "${used.name}" in ${used.deleted ? "the deleted project " : ""}"${used.project}" uses this schedule. ${used.deleted ? "Restore the project to change it, or wait until it is removed for good." : "Remove it there first."}`);
    await tx.delete(onCallSchedules).where(eq(onCallSchedules.id, id));
    return row;
  });
  if ("ok" in result) return result;
  await audit(actor, "on_call_schedule_deleted", "on_call_schedule", id, { name: result.name });
  return { ok: true };
}

/** Owners and admins cover any schedule; others only one that pages their project. */
async function coverRefused(actor: OnCallActor, scheduleId: string): Promise<Failure | null> {
  if (canManageSchedules(actor)) return null;
  const uses = await projectsUsing(actor.organizationId, [scheduleId]);
  return uses.some((use) => use.id === actor.project.id) ? null : fail("forbidden", "Only organization owners and admins can change cover on a schedule this project does not use");
}

/** Refuses cover for a shift that someone changed since the form showed it. Only the part of the cover inside that shift counts. */
async function shiftChanged(tx: Tx, actor: OnCallActor, scheduleId: string, cover: z.output<typeof coverInputSchema>, shown: z.output<typeof shownShiftSchema>): Promise<Failure | null> {
  const from = new Date(Math.max(cover.startsAt.getTime(), shown.shownFrom.getTime(), Date.now()));
  const to = new Date(Math.min(cover.endsAt.getTime(), shown.shownTo.getTime()));
  if (to <= from) return null;
  const rotation = (await loadRotation(scheduleScope(actor), scheduleId, from, tx))!;
  const other = calendarShifts(rotation, from, to).find((shift) => shift.userId !== shown.shownUserId || (shown.shownCoverId !== undefined && shift.coverId !== shown.shownCoverId));
  if (!other) return null;
  const [person] = other.userId ? await tx.select({ name: user.name }).from(user).where(eq(user.id, other.userId)).limit(1) : [];
  return fail("conflict", `Someone changed this shift since you opened it. Now ${person ? `${person.name} is` : "nobody is"} on call${other.startsAt <= new Date() ? "" : " for part of it"}. Check the calendar, then try again.`);
}

/** Someone else takes over for a while. The newest cover wins where two overlap. */
export async function addCover(actor: OnCallActor, scheduleId: string, input: unknown, shownInput?: Record<string, string>): Promise<OnCallResult<{ schedule: ScheduleView }>> {
  const parsed = coverInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const shown = shownInput && "shownUserId" in shownInput ? shownShiftSchema.safeParse(shownInput) : null;
  if (shown && !shown.success) return invalid(shown.error);
  if (parsed.data.endsAt <= new Date()) return fail("invalid", "Cover must end in the future");
  const refused = (await gate(actor, "update")) ?? (await coverRefused(actor, scheduleId));
  if (refused) return refused;
  const result = await db.transaction(async (tx) => {
    await lockOrganization(tx, actor.organizationId, [parsed.data.userId]);
    const [row] = await tx.select().from(onCallSchedules).where(scopedSchedule(actor, scheduleId)).for("update");
    if (!row) return fail("not_found", "Schedule not found");
    const unknown = await unknownPerson(actor, canManageSchedules(actor) ? null : actor.project.id, [parsed.data.userId], tx);
    if (unknown) return unknown;
    const changed = shown && (await shiftChanged(tx, actor, scheduleId, parsed.data, shown.data));
    if (changed) return changed;
    const [upcoming] = await tx.select({ n: count() }).from(onCallOverrides).where(and(eq(onCallOverrides.scheduleId, scheduleId), gt(onCallOverrides.endsAt, new Date())));
    if (upcoming!.n >= MAX_UPCOMING_COVERS) return fail("conflict", `A schedule can have at most ${MAX_UPCOMING_COVERS} upcoming covers`);
    const tellShifts = await watchShifts(tx, row, actor.userId, new Date());
    await tx.insert(onCallOverrides).values({ scheduleId, ...parsed.data, createdByUserId: actor.userId });
    await tellShifts(parsed.data.startsAt, parsed.data.endsAt);
    await tx.update(onCallSchedules).set({ nextCheckAt: sql`now()` }).where(eq(onCallSchedules.id, scheduleId));
    return row;
  });
  if ("ok" in result) return result;
  await audit(actor, "on_call_cover_added", "on_call_schedule", scheduleId, { coverUserId: parsed.data.userId, startsAt: parsed.data.startsAt.toISOString(), endsAt: parsed.data.endsAt.toISOString() });
  return { ok: true, schedule: await scheduleDetail(actor, result) };
}

export async function removeCover(actor: OnCallActor, scheduleId: string, coverId: string): Promise<OnCallResult<{ schedule: ScheduleView }>> {
  const refused = (await gate(actor, "update", { paid: false })) ?? (await coverRefused(actor, scheduleId));
  if (refused) return refused;
  const result = await db.transaction(async (tx) => {
    await lockOrganization(tx, actor.organizationId);
    const [row] = await tx.select().from(onCallSchedules).where(scopedSchedule(actor, scheduleId)).for("update");
    if (!row) return fail("not_found", "Cover not found");
    const tellShifts = await watchShifts(tx, row, actor.userId, new Date());
    const [removed] = await tx.delete(onCallOverrides).where(and(eq(onCallOverrides.id, coverId), eq(onCallOverrides.scheduleId, scheduleId))).returning();
    if (!removed) return fail("not_found", "Cover not found");
    await tellShifts(removed.startsAt, removed.endsAt);
    await tx.update(onCallSchedules).set({ nextCheckAt: sql`now()` }).where(eq(onCallSchedules.id, scheduleId));
    return row;
  });
  if ("ok" in result) return result;
  await audit(actor, "on_call_cover_removed", "on_call_schedule", scheduleId, { coverId });
  return { ok: true, schedule: await scheduleDetail(actor, result) };
}

async function toPolicyViews(actor: OnCallActor, rows: PolicyRow[]): Promise<PolicyView[]> {
  if (!rows.length) return [];
  const ids = (type: EscalationStep["targetType"]) => [...new Set(rows.flatMap((row) => row.steps.filter((s) => s.targetType === type).map((s) => s.targetId)))];
  const now = new Date();
  // Policies of one project often use the same schedule: it is read once.
  const rotations = new Map<string, ReturnType<typeof loadRotation>>();
  const rotationOf = (id: string) => {
    if (!rotations.has(id)) rotations.set(id, loadRotation({ organizationId: actor.organizationId, projectId: actor.project.id }, id, now));
    return rotations.get(id)!;
  };
  const [people, schedules, channels, services, project, alone] = await Promise.all([
    names(ids("user")),
    ids("schedule").length ? db.select({ id: onCallSchedules.id, name: onCallSchedules.name }).from(onCallSchedules).where(and(inArray(onCallSchedules.id, ids("schedule")), eq(onCallSchedules.organizationId, actor.organizationId))) : [],
    ids("channel").length ? db.select({ id: notificationProviders.id, name: notificationProviders.name }).from(notificationProviders).where(and(inArray(notificationProviders.id, ids("channel")), eq(notificationProviders.projectId, actor.project.id))) : [],
    db.select({ id: sreServices.id, name: sreServices.name, policyId: sreServices.escalationPolicyId }).from(sreServices).where(and(eq(sreServices.projectId, actor.project.id), inArray(sreServices.escalationPolicyId, rows.map((row) => row.id)))).orderBy(asc(sreServices.name)),
    db.select({ policyId: notificationPolicies.escalationPolicyId }).from(notificationPolicies).where(eq(notificationPolicies.projectId, actor.project.id)).limit(1),
    Promise.all(rows.map((row) => onlyPerson(row, now, db, rotationOf))),
  ]);
  const targets = new Map([...people, ...schedules.map((s) => [s.id, s.name] as const), ...channels.map((c) => [c.id, c.name] as const)]);
  return rows.map((row, index) => ({
    id: row.id, name: row.name, repeatCount: row.repeatCount, askAgainMinutes: row.askAgainMinutes, callUnanswered: row.callUnanswered, wholeProject: project[0]?.policyId === row.id,
    steps: row.steps.map((s) => ({ ...s, targetName: targets.get(s.targetId) ?? null })),
    services: services.filter((service) => service.policyId === row.id).map(({ id, name }) => ({ id, name })),
    ...(alone[index] && { onePersonRounds: ONE_PERSON_ROUNDS }),
  }));
}

/** `severities` page people in this project: its own, or `defaultSeverities` while `usesDefault`. */
export type OnCallSettings = { severities: string[]; defaultSeverities: string[]; usesDefault: boolean };

async function readSettings(actor: OnCallActor): Promise<OnCallSettings> {
  const [row] = await db.select({ defaultSeverities: organization.onCallPageSeverities, own: notificationPolicies.pageSeverities }).from(organization)
    .leftJoin(notificationPolicies, eq(notificationPolicies.projectId, actor.project.id)).where(eq(organization.id, actor.organizationId)).limit(1);
  return { severities: row!.own ?? row!.defaultSeverities, defaultSeverities: row!.defaultSeverities, usesDefault: !row!.own };
}

export async function getSettings(actor: OnCallActor): Promise<OnCallResult<OnCallSettings>> {
  return (await gate(actor, "view")) ?? { ok: true, ...(await readSettings(actor)) };
}

export async function listPolicies(actor: OnCallActor): Promise<OnCallResult<{ policies: PolicyView[] } & OnCallSettings>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const [rows, settings] = await Promise.all([
    db.select().from(escalationPolicies).where(and(eq(escalationPolicies.organizationId, actor.organizationId), eq(escalationPolicies.projectId, actor.project.id))).orderBy(asc(escalationPolicies.name)).limit(MAX_POLICIES),
    readSettings(actor),
  ]);
  return { ok: true, policies: await toPolicyViews(actor, rows), ...settings };
}

export async function getPolicy(actor: OnCallActor, id: string): Promise<OnCallResult<{ policy: PolicyView }>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const rows = await db.select().from(escalationPolicies).where(scopedPolicy(actor, id)).limit(1);
  const [policy] = await toPolicyViews(actor, rows);
  return policy ? { ok: true, policy } : fail("not_found", "Escalation policy not found");
}

/** Schedules must be of this organization, people and channels of this project. `kept`: targets the policy already had, which may have been switched off since. */
async function stepsError(actor: OnCallActor, tx: Tx, steps: EscalationStep[], kept: EscalationStep[] = []): Promise<Failure | null> {
  const fresh = steps.filter((s) => !kept.some((k) => k.targetType === s.targetType && k.targetId === s.targetId));
  const of = (type: EscalationStep["targetType"]) => [...new Set(fresh.filter((s) => s.targetType === type).map((s) => s.targetId))];
  const scheduleIds = of("schedule");
  if (scheduleIds.length) {
    const found = await tx.select({ id: onCallSchedules.id }).from(onCallSchedules).where(and(inArray(onCallSchedules.id, scheduleIds), eq(onCallSchedules.organizationId, actor.organizationId)));
    if (found.length !== scheduleIds.length) return fail("invalid", "A schedule was not found in this organization");
  }
  const unknown = await unknownPerson(actor, actor.project.id, of("user"), tx);
  if (unknown) return unknown;
  const channelIds = of("channel");
  // Held until the policy is saved, so a channel deleted meanwhile cannot end up in a step.
  if (channelIds.length) await tx.select({ id: notificationProviders.id }).from(notificationProviders).where(inArray(notificationProviders.id, channelIds)).for("share");
  const channels = await listPolicyProviders(actor.organizationId, actor.project.id, channelIds, tx);
  if (channels.length !== channelIds.length) return fail("invalid", "A notification channel was not found in this project, or is switched off");
  if (channels.some((c) => isPagingWebhook(c.type, decryptNotificationProviderConfig(c.config, c.projectId ?? undefined) as Record<string, unknown>))) {
    return fail("invalid", "A webhook with a preset or template cannot be an escalation step. Pick a chat, email or plain webhook channel.");
  }
  return null;
}

/** A schedule that was not used yet tells whoever is on call as soon as a policy pages it. */
async function checkSchedules(tx: Tx, steps: EscalationStep[]) {
  const ids = steps.filter((s) => s.targetType === "schedule").map((s) => s.targetId);
  if (ids.length) await tx.update(onCallSchedules).set({ nextCheckAt: sql`now()` }).where(inArray(onCallSchedules.id, ids));
}

/** Links the policy to the project and to services. The moment is kept: incidents opened before it are not paged. */
async function link(tx: Tx, actor: OnCallActor, policyId: string, wholeProject: boolean | undefined, serviceIds: string[] | undefined): Promise<Failure | null> {
  if (wholeProject) {
    const linked = { escalationPolicyId: policyId, escalationPolicySince: sql`now()` };
    await tx.insert(notificationPolicies).values({ ...scopeOf(actor), ...linked })
      .onConflictDoUpdate({ target: notificationPolicies.projectId, set: linked, setWhere: sql`${notificationPolicies.escalationPolicyId} IS DISTINCT FROM ${policyId}::uuid` });
  } else if (wholeProject === false) {
    await tx.update(notificationPolicies).set({ escalationPolicyId: null, escalationPolicySince: null }).where(and(eq(notificationPolicies.projectId, actor.project.id), eq(notificationPolicies.escalationPolicyId, policyId)));
  }
  if (!serviceIds) return null;
  const mine = and(eq(sreServices.organizationId, actor.organizationId), eq(sreServices.projectId, actor.project.id));
  if (serviceIds.length) {
    const found = await tx.select({ id: sreServices.id }).from(sreServices).where(and(mine, inArray(sreServices.id, serviceIds)));
    if (found.length !== serviceIds.length) return fail("invalid", "A service was not found in this project");
    await tx.update(sreServices).set({ escalationPolicyId: policyId, escalationPolicySince: sql`now()` }).where(and(mine, inArray(sreServices.id, serviceIds), sql`${sreServices.escalationPolicyId} IS DISTINCT FROM ${policyId}::uuid`));
  }
  await tx.update(sreServices).set({ escalationPolicyId: null, escalationPolicySince: null })
    .where(and(mine, eq(sreServices.escalationPolicyId, policyId), serviceIds.length ? sql`${sreServices.id} <> ALL(${`{${serviceIds.join(",")}}`}::uuid[])` : undefined));
  return null;
}

/** Undoes the transaction and returns the reason. */
class Refused extends Error {
  constructor(readonly failure: Failure) { super(failure.error); }
}
const orRefuse = (failure: Failure | null) => { if (failure) throw new Refused(failure); };
const refusable = async <T extends object>(work: () => Promise<OnCallResult<T>>, what = "An escalation policy"): Promise<OnCallResult<T>> => {
  try { return await saved(work, what); } catch (error) { if (error instanceof Refused) return error.failure; throw error; }
};

/** Throws `Refused`. */
async function insertPolicy(tx: Tx, actor: OnCallActor, { wholeProject, serviceIds, ...fields }: z.output<typeof policyInputSchema>, limit: OnCallLimit | null): Promise<PolicyRow> {
  if (limit) {
    // shortcut: restoring a deleted project can bring back one policy over the limit; count deleted projects too if that is misused.
    const [all] = await tx.select({ n: count() }).from(escalationPolicies).where(and(eq(escalationPolicies.organizationId, actor.organizationId), notInDeletedProject(escalationPolicies.projectId)));
    if (all!.n >= limit.max) orRefuse({ ok: false, code: "subscription_required", error: limit.error });
  }
  const [total] = await tx.select({ n: count() }).from(escalationPolicies).where(eq(escalationPolicies.projectId, actor.project.id));
  if (total!.n >= MAX_POLICIES) orRefuse(fail("conflict", `A project can have at most ${MAX_POLICIES} escalation policies`));
  orRefuse(await stepsError(actor, tx, fields.steps));
  const [created] = await tx.insert(escalationPolicies).values({ ...scopeOf(actor), ...fields }).returning();
  await checkSchedules(tx, fields.steps);
  orRefuse(await link(tx, actor, created!.id, wholeProject, serviceIds));
  return created!;
}

export async function createPolicy(actor: OnCallActor, input: unknown): Promise<OnCallResult<{ policy: PolicyView }>> {
  const parsed = policyInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const refused = await gate(actor, "configure");
  if (refused) return refused;
  const limit = await onCallLimit(actor.organizationId, "policy");
  return refusable(async (): Promise<OnCallResult<{ policy: PolicyView }>> => {
    const row = await db.transaction(async (tx) => {
      await lockOnCall(tx, actor);
      return insertPolicy(tx, actor, parsed.data, limit);
    });
    await audit(actor, "escalation_policy_created", "escalation_policy", row.id, { name: row.name });
    return { ok: true, policy: (await toPolicyViews(actor, [row]))[0]! };
  });
}

/** A project's first on-call: a schedule and a policy for the whole project, saved together or not at all. Whoever is on call is paged first, then the next person in turn, then the project admins. One person is paged again until someone acknowledges or the limit. */
export async function setUpOnCall(actor: OnCallActor, input: unknown): Promise<OnCallResult<{ schedule: ScheduleView; policy: PolicyView }>> {
  const parsed = setUpInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const refused = handoffError(parsed.data) ?? (await gate(actor, "configure", { organization: true }));
  if (refused) return refused;
  const [scheduleLimit, policyLimit] = [await onCallLimit(actor.organizationId, "schedule"), await onCallLimit(actor.organizationId, "policy")];
  const { waitMinutes, ...rotation } = parsed.data;
  return refusable(async (): Promise<OnCallResult<{ schedule: ScheduleView; policy: PolicyView }>> => {
    const { schedule, policy } = await db.transaction(async (tx) => {
      await lockOrganization(tx, actor.organizationId, rotation.memberIds);
      await lockOnCall(tx, actor);
      const [existing] = await tx.select({ id: escalationPolicies.id }).from(escalationPolicies).where(eq(escalationPolicies.projectId, actor.project.id)).limit(1);
      if (existing) orRefuse(fail("conflict", "This project already has an escalation policy. Change it under Escalation policies."));
      const [project] = await tx.select({ name: projects.name }).from(projects).where(and(eq(projects.id, actor.project.id), eq(projects.organizationId, actor.organizationId))).limit(1);
      const name = project!.name.slice(0, 100);
      const schedule = await insertSchedule(tx, actor, { ...rotation, name }, scheduleLimit, actor.project.id);
      const onCall = { targetType: "schedule" as const, targetId: schedule.id, waitMinutes };
      const policy = await insertPolicy(tx, actor, policyInputSchema.parse({ name, steps: [onCall, { ...onCall, next: true }], repeatCount: 0, wholeProject: true }), policyLimit);
      return { schedule, policy };
    });
    await audit(actor, "on_call_schedule_created", "on_call_schedule", schedule.id, { name: schedule.name });
    await audit(actor, "escalation_policy_created", "escalation_policy", policy.id, { name: policy.name });
    return { ok: true, schedule: await scheduleDetail(actor, schedule), policy: (await toPolicyViews(actor, [policy]))[0]! };
  }, "A schedule");
}

/** A page in progress keeps the steps it started with. */
export async function updatePolicy(actor: OnCallActor, id: string, input: unknown): Promise<OnCallResult<{ policy: PolicyView }>> {
  const parsed = policyUpdateSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const refused = await gate(actor, "configure");
  if (refused) return refused;
  const { wholeProject, serviceIds, keepCurrent, ...fields } = parsed.data;
  return refusable(async (): Promise<OnCallResult<{ policy: PolicyView }>> => {
    const row = await db.transaction(async (tx) => {
      await lockOnCall(tx, actor);
      const [before] = await tx.select().from(escalationPolicies).where(scopedPolicy(actor, id)).for("update");
      if (!before) throw new Refused(fail("not_found", "Escalation policy not found"));
      if (wholeProject && keepCurrent) {
        const [current] = await tx.select({ id: notificationPolicies.escalationPolicyId }).from(notificationPolicies).where(eq(notificationPolicies.projectId, actor.project.id));
        if (current?.id && current.id !== id) throw new Refused(fail("conflict", "Another escalation policy already covers this project. Edit this policy to replace it."));
      }
      if (fields.steps) orRefuse(await stepsError(actor, tx, fields.steps, before.steps));
      const [updated] = await tx.update(escalationPolicies).set({ ...fields, updatedAt: new Date() }).where(eq(escalationPolicies.id, id)).returning();
      if (fields.steps) await checkSchedules(tx, fields.steps);
      orRefuse(await link(tx, actor, id, wholeProject, serviceIds));
      return updated!;
    });
    await audit(actor, "escalation_policy_updated", "escalation_policy", id, { fields: Object.keys(parsed.data) });
    return { ok: true, policy: (await toPolicyViews(actor, [row]))[0]! };
  });
}

export async function deletePolicy(actor: OnCallActor, id: string): Promise<OnCallResult<object>> {
  const refused = await gate(actor, "configure", { paid: false });
  if (refused) return refused;
  const [row] = await db.delete(escalationPolicies).where(scopedPolicy(actor, id)).returning({ name: escalationPolicies.name });
  if (!row) return fail("not_found", "Escalation policy not found");
  await audit(actor, "escalation_policy_deleted", "escalation_policy", id, { name: row.name });
  return { ok: true };
}

/** Which severities page in this project, whichever policy an incident uses. Null: the default. */
export async function saveSettings(actor: OnCallActor, input: unknown): Promise<OnCallResult<OnCallSettings>> {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const refused = await gate(actor, "configure");
  if (refused) return refused;
  const pageSeverities = parsed.data.severities && [...parsed.data.severities].sort();
  await db.insert(notificationPolicies).values({ ...scopeOf(actor), pageSeverities }).onConflictDoUpdate({ target: notificationPolicies.projectId, set: { pageSeverities } });
  await audit(actor, "on_call_settings_updated", "project", actor.project.id, { severities: pageSeverities ?? "default" });
  return { ok: true, ...(await readSettings(actor)) };
}

/** Pages everyone the policy would page right now, marked as a test. Channels are tested on their own page, and a next person in turn when it is theirs. */
export async function sendTestPage(actor: OnCallActor, policyId: string): Promise<OnCallResult<{ people: Person[] }>> {
  const refused = await gate(actor, "configure");
  if (refused) return refused;
  const [policy] = await db.select().from(escalationPolicies).where(scopedPolicy(actor, policyId)).limit(1);
  if (!policy) return fail("not_found", "Escalation policy not found");
  const people = new Map<string, Person>();
  const now = new Date();
  for (const { targetType, targetId, next } of policy.steps) {
    if (targetType === "channel" || next) continue;
    const rotation = targetType === "schedule" ? await loadRotation(policy, targetId, now) : null;
    const userId = targetType === "user" ? targetId : rotation && onCallAt(rotation, now)?.userId;
    const person = userId && (await pageablePerson(actor.organizationId, actor.project.id, userId));
    if (person) people.set(person.id, { id: person.id, name: person.name });
  }
  if (!people.size) return fail("conflict", policy.steps.some((step) => step.targetType === "channel") ? "No person would be paged right now. Test the channels under Notifications" : "Nobody would be paged right now");
  const tooMany = limited(await checkOnCallTestRateLimit(actor.project.id), "Too many test pages. Try again in a few minutes.");
  if (tooMany) return tooMany;
  const ids = [...people.keys()];
  const calls = policy.callUnanswered ? [...(await usersWithCallNumber(ids))].map((userId) => ({ ...scopeOf(actor), kind: "test" as const, userId, method: "call" as const })) : [];
  await db.insert(onCallDeliveries).values([...(await messagesTo(ids, { ...scopeOf(actor), kind: "test" })), ...calls]);
  await audit(actor, "on_call_test_page_sent", "escalation_policy", policyId, { people: people.size });
  return { ok: true, people: [...people.values()] };
}

const whoIsPagedSchema = z.strictObject({ severity: z.enum(["sev1", "sev2", "sev3", "sev4"]), monitorId: uuid.optional(), jobId: uuid.optional(), serviceId: uuid.optional(), next: z.literal("true").optional() })
  .refine(({ monitorId, jobId, serviceId }) => [monitorId, jobId, serviceId].filter(Boolean).length <= 1, "Send only one of a monitor, a job or a service");

/** Who a new incident of this severity would page. The own policy of the service counts too: the one given, or that of a saved monitor or job. */
export async function whoIsPagedFor(actor: OnCallActor, query: unknown): Promise<OnCallResult<{ who: WhoIsPaged }>> {
  const parsed = whoIsPagedSchema.safeParse(query);
  if (!parsed.success) return invalid(parsed.error);
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const { severity, monitorId, jobId, serviceId, next } = parsed.data;
  if (serviceId) {
    if (!(await resolveIncidentResources(db, scopeOf(actor), { serviceIds: [serviceId], monitorIds: [] }))) return fail("not_found", "Service not found in this project");
    return { ok: true, who: await whoIsPaged(scopeOf(actor), severity, serviceId, Boolean(next)) };
  }
  const sourceId = monitorId ?? jobId;
  const service = sourceId ? await findServiceForSource(db, { ...scopeOf(actor), sourceType: monitorId ? "monitor" : "job", sourceId }) : undefined;
  return { ok: true, who: await whoIsPaged(scopeOf(actor), severity, service?.id, Boolean(next)) };
}

/** People who can be paged. Owners and admins, who build the schedules, also see people of other projects (`inProject` false). */
export async function listOnCallPeople(actor: OnCallActor): Promise<OnCallResult<{
  people: Array<Person & { inProject: boolean; emailOnly: boolean }>;
  /** Organization viewers who cannot be on call, using the same eligibility rule as `listResponders`. Both counts are 0 for people who may not see the members. */
  viewersNotOnCall: number;
  /** Invitations still open, for a role that can be on call. */
  pendingInvitations: number;
}>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const all = canManageSchedules(actor);
  const [responders, viewerRows, [pending]] = await Promise.all([
    listResponders(actor.organizationId),
    db.select({ userId: member.userId }).from(member)
      .where(and(eq(member.organizationId, actor.organizationId), eq(member.role, "project_viewer"))),
    db.select({ n: count() }).from(invitation)
      .where(and(eq(invitation.organizationId, actor.organizationId), eq(invitation.status, "pending"), ne(invitation.role, "project_viewer"), gt(invitation.expiresAt, new Date()))),
  ]);
  const responderIds = new Set(responders.map((person) => person.id));
  const people = responders.map((person) => ({ id: person.id, name: person.name, inProject: canRespond(person, actor.project.id) })).filter((person) => all || person.inProject);
  const phones = await usersWithPhone(people.map((person) => person.id));
  return {
    ok: true,
    people: people.map((person) => ({ ...person, emailOnly: !phones.has(person.id) })),
    viewersNotOnCall: all ? viewerRows.filter(({ userId }) => !responderIds.has(userId)).length : 0,
    pendingInvitations: all ? pending!.n : 0,
  };
}

/** Whether policies here can call people, and who of those the caller sees has no verified number. Null where the switch is not shown. */
export async function callSetup(actor: OnCallActor): Promise<OnCallResult<{ calls: { included: boolean; noNumber: string[] } | null }>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  if (!callsConfigured()) return { ok: true, calls: null };
  const [list, max] = await Promise.all([listOnCallPeople(actor), monthlyCallLimit(actor.organizationId)]);
  if (!list.ok) return list;
  const reachable = await usersWithCallNumber(list.people.map((person) => person.id));
  return { ok: true, calls: { included: max !== 0, noNumber: list.people.filter((person) => !reachable.has(person.id)).map((person) => person.id) } };
}

export type PageView = {
  id: string; kind: string; method: string | null; status: string; at: Date; sentAt: Date | null;
  /** The incident whose page this one was sent together with. */
  joinedIncidentNumber?: number;
  reason?: string;
  /** What is special about it: the check failed again after it had passed. */
  note?: string;
  /** An update without an alarm, not a page. */
  quiet?: true;
  /** Phone calls only: what became of it, or why there was none. */
  callResult?: string;
  /** 1 is the first step. Null when no step was taken. */
  step: number | null;
  person: Person | null; channel: { id: string; name: string } | null;
  incident: { id: string; number: number; title: string } | null;
};

type PageRow = PageView & { runId: string | null; /** Of the incident's current opening, after this page. Null for an earlier opening, whose answer is not kept. */ acknowledged: boolean | null };

const pages = async (where: ReturnType<typeof and>, limit: number, showReason = true): Promise<PageView[]> =>
  (await pageRows(where, limit, showReason)).map(({ runId: _run, acknowledged: _acknowledged, ...page }) => page);

async function pageRows(where: ReturnType<typeof and>, limit: number, showReason = true): Promise<PageRow[]> {
  const rows = await db.select({
    // A more severe page sounded itself, also when it continued a group.
    joinedIncidentNumber: sql<number | null>`(SELECT i.incident_number FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id
      WHERE d.id = ${onCallDeliveries.joinedId} AND ${onCallDeliveries.severity} >= d.severity)`,
    id: onCallDeliveries.id, kind: onCallDeliveries.kind, method: onCallDeliveries.method, status: onCallDeliveries.status, at: onCallDeliveries.createdAt, sentAt: onCallDeliveries.sentAt, callResult: onCallDeliveries.callResult,
    position: onCallDeliveries.position, steps: onCallRuns.steps, personId: user.id, personName: user.name, channelId: notificationProviders.id, channelName: notificationProviders.name,
    incidentId: sreIncidents.id, number: sreIncidents.incidentNumber, title: sreIncidents.title, userId: onCallDeliveries.userId, reopened: sql<boolean>`${onCallRuns.openedAt} > ${sreIncidents.createdAt}`,
    acknowledged: sql<boolean | null>`CASE WHEN ${onCallRuns.openedAt} = coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt}) THEN coalesce(${sreIncidents.acknowledgedAt} >= ${onCallDeliveries.createdAt}, false)
      OR EXISTS (SELECT 1 FROM sre_incident_timeline_events t WHERE t.incident_id = ${sreIncidents.id} AND t.created_at >= ${onCallDeliveries.createdAt} AND t.event_data->>'state' = 'acknowledged') END`,
    runId: onCallDeliveries.runId, again: againReason(sql`${onCallRuns.id}`, sql`${onCallDeliveries.createdAt}`),
  }).from(onCallDeliveries)
    .leftJoin(onCallRuns, eq(onCallRuns.id, onCallDeliveries.runId)).leftJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .leftJoin(user, eq(user.id, onCallDeliveries.userId)).leftJoin(notificationProviders, eq(notificationProviders.id, onCallDeliveries.channelId))
    .where(where).orderBy(desc(onCallDeliveries.createdAt), desc(onCallDeliveries.id)).limit(limit);
  return rows.map((row) => ({
    id: row.id, kind: isQuestion(row) ? "question" : row.kind, method: row.method, status: row.status, at: row.at, sentAt: row.sentAt,
    ...(row.joinedIncidentNumber && row.status === "sent" ? { joinedIncidentNumber: row.joinedIncidentNumber } : {}),
    ...(row.kind === "page" && row.position === null && !row.userId && row.status === "cancelled"
      ? { method: null, ...(showReason ? { reason: HOLD_EXPIRED_REASON } : {}) } : {}),
    ...(isUpdate(row) ? { quiet: true as const, note: "Failing again, told without an alarm" } : row.again && row.kind === "page" ? { note: row.again === "no_answer" ? "Paging again: it was acknowledged, but nobody answered" : "Paging again: whoever acknowledged it can no longer be paged for this project" } : row.reopened ? { note: "Failing again" } : {}),
    ...(row.callResult ? { callResult: row.callResult } : {}),
    step: row.kind === "page" && row.position !== null && row.steps ? (row.position % row.steps.length) + 1 : null,
    person: row.personId ? { id: row.personId, name: row.personName! } : null,
    channel: row.channelId ? { id: row.channelId, name: row.channelName! } : null,
    incident: row.incidentId ? { id: row.incidentId, number: row.number!, title: row.title! } : null,
    runId: row.runId, acknowledged: row.acknowledged,
  }));
}

/** One person or channel paged at one step, however many ways it went out. No `methods`: it could not be sent. */
export type RecentPage = Pick<PageView, "id" | "at" | "step" | "person" | "channel"> & { incident: NonNullable<PageView["incident"]>; methods: string[]; acknowledged: boolean | null };

/** The last pages of the project for incidents: no tests, shift notices, questions or updates without an alarm, and none that is still on its way. */
export async function recentPages(actor: OnCallActor, limit = 10): Promise<OnCallResult<{ pages: RecentPage[] }>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const rows = await pageRows(and(
    eq(onCallDeliveries.projectId, actor.project.id), eq(onCallDeliveries.organizationId, actor.organizationId),
    inArray(onCallDeliveries.kind, ["page", "fallback"]), inArray(onCallDeliveries.status, ["sent", "failed"]),
  ), limit * 6);
  const groups = new Map<string, RecentPage>();
  for (const row of rows) {
    const target = row.person ?? row.channel;
    if (!target || !row.incident || row.quiet || row.kind === "question") continue;
    // Repeats of a step are one entry. A page from before an answer is another one than a page after it, when paging started again.
    const key = [row.runId, row.kind, row.step, target.id, row.acknowledged].join(":");
    const { id, at, step, person, channel, incident, acknowledged } = row;
    const page = groups.get(key) ?? { id, at, step, person, channel, incident, methods: [], acknowledged };
    // The rows come newest first, so the group keeps the time of the last one.
    if (row.method && row.status === "sent" && !page.methods.includes(row.method)) page.methods.push(row.method);
    groups.set(key, page);
  }
  return { ok: true, pages: [...groups.values()].slice(0, limit) };
}

export type OnCallStats = { acknowledged: number; medianAcknowledgeMinutes: number | null; people: Array<Person & { pages: number; nightPages: number }> };

/** The newest pages, and how the last 30 days went. Night is 22:00 to 07:00 in the schedule's time zone (UTC without one). */
export async function pageLog(actor: OnCallActor, limit = 50): Promise<OnCallResult<{ pages: PageView[]; stats: OnCallStats }>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const rows = Math.min(Math.max(limit, 1), 200);
  // A shift notice goes out once, however many projects use the schedule, and belongs in the log of each.
  const sharedNotice = and(ne(onCallDeliveries.projectId, actor.project.id), inArray(onCallDeliveries.kind, ["shift", "upcoming", "removed"]), sql`${onCallDeliveries.scheduleId} IN (SELECT (step->>'targetId')::uuid
    FROM ${escalationPolicies}, jsonb_array_elements(${escalationPolicies.steps}) AS step WHERE ${escalationPolicies.projectId} = ${actor.project.id}::uuid AND step->>'targetType' = 'schedule')`);
  const organizationPages = eq(onCallDeliveries.organizationId, actor.organizationId);
  const [own, shared, [ack], people] = await Promise.all([
    // Two queries, so that each can use an index.
    pages(and(eq(onCallDeliveries.projectId, actor.project.id), organizationPages), rows),
    pages(and(sharedNotice, organizationPages), rows),
    // Whatever way the run ended: an answer after the last step counts too. Only the current opening, since acknowledged_at is its own.
    // The first answer counts: one that comes after "Still working on this?" had no reply says nothing about the page.
    db.execute<{ n: number; median: number | null }>(sql`
      SELECT count(*)::int AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM least(i.acknowledged_at, (SELECT min(t.created_at) FROM sre_incident_timeline_events t WHERE t.incident_id = i.id AND t.created_at >= r.opened_at AND t.event_data->>'state' = 'acknowledged')) - r.opened_at) / 60)::float AS median
      FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id
      WHERE r.project_id = ${actor.project.id}::uuid AND r.created_at > now() - interval '30 days' AND coalesce(i.reopened_at, i.created_at) = r.opened_at AND i.acknowledged_at >= r.opened_at`),
    db.execute<{ id: string; name: string; pages: number; night: number }>(sql`
      -- One page can go out by email and by phone.
      SELECT u.id, u.name, count(DISTINCT (d.run_id, d.position))::int AS pages,
        count(DISTINCT (d.run_id, d.position)) FILTER (WHERE extract(hour FROM d.sent_at AT TIME ZONE coalesce(s.timezone, 'UTC')) >= 22 OR extract(hour FROM d.sent_at AT TIME ZONE coalesce(s.timezone, 'UTC')) < 7)::int AS night
      FROM on_call_deliveries d JOIN "user" u ON u.id = d.user_id LEFT JOIN on_call_schedules s ON s.id = d.schedule_id
      WHERE d.project_id = ${actor.project.id}::uuid AND d.created_at > now() - interval '30 days' AND (d.kind = 'fallback' OR (d.kind = 'page' AND d.position IS NOT NULL)) AND d.status = 'sent'
      GROUP BY u.id, u.name ORDER BY pages DESC, u.name LIMIT 50`),
  ]);
  return {
    ok: true, pages: [...own, ...shared].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, rows),
    stats: {
      acknowledged: ack!.n, medianAcknowledgeMinutes: ack!.median === null ? null : Math.round(ack!.median * 10) / 10,
      people: people.map((row) => ({ id: row.id, name: row.name, pages: row.pages, nightPages: row.night })),
    },
  };
}

export type IncidentPaging = {
  /** Open incidents the reader was paged for together with this one. */
  others?: OtherIncident[];
  status: string;
  /** Send both back to move on or pass it: they stop a second click from skipping a step, and an old screen from acting on a newer one. */
  runId?: string;
  position: number;
  pagedNow: PageView | null;
  /** The person who acknowledged is asked "Still working on this?" now. Without an answer `next` is paged. */
  question?: { person: Person };
  next: { at: Date; type: EscalationStep["targetType"] | "admins"; name: string | null } | null;
  pages: PageView[];
};

type IncidentPagingResult = { paging: IncidentPaging | null; notPaged: NotPaged | null };

/** The incident's newest page run; `paging` is null when there is none. `notPaged` says why nobody was paged, when that is known. */
export async function incidentPaging(actor: OnCallActor, incidentId: string): Promise<OnCallResult<IncidentPagingResult>> {
  const result = await incidentPagingWithNext(actor, incidentId);
  if (!result.ok) return result;
  const { nextUserId: _nextUserId, ...answer } = result;
  return answer;
}

/** The same with the id of the person paged next, which the command line, MCP and the phone are not sent. */
export async function incidentPagingWithNext(actor: OnCallActor, incidentId: string): Promise<OnCallResult<IncidentPagingResult & { nextUserId: string | null }>> {
  const refused = await gate(actor, "view");
  if (refused) return refused;
  const [run] = await db.select().from(onCallRuns)
    .where(and(eq(onCallRuns.incidentId, incidentId), eq(onCallRuns.organizationId, actor.organizationId), eq(onCallRuns.projectId, actor.project.id))).orderBy(desc(onCallRuns.openedAt)).limit(1);
  const [incident] = await db.select({ openedAt: sql<Date>`coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt})`.mapWith(sreIncidents.createdAt) }).from(sreIncidents)
    .where(and(eq(sreIncidents.id, incidentId), eq(sreIncidents.organizationId, actor.organizationId), eq(sreIncidents.projectId, actor.project.id))).limit(1);
  if (!incident) return fail("not_found", "Incident not found");
  const notPaged = await whyNotPaged(incidentId, run);
  if (!run) return { ok: true, paging: null, notPaged, nextUserId: null };
  const list = await pages(eq(onCallDeliveries.runId, run.id), 100, run.openedAt.getTime() === incident.openedAt.getTime());
  let next: IncidentPaging["next"] = null;
  let nextUserId: string | null = null;
  const [asked] = run.askedAt
    ? await db.select({ id: user.id, name: user.name, until: sql<Date>`(SELECT ${answerBy} FROM on_call_runs r WHERE r.id = ${run.id}::uuid)`.mapWith(onCallRuns.askedAt) }).from(sreIncidents).innerJoin(user, eq(user.id, sreIncidents.acknowledgedByUserId)).where(and(eq(sreIncidents.id, incidentId), questionOpen(sql`${run.id}::uuid`))).limit(1)
    : [];
  // Without an answer paging starts with the first step.
  const steps = asked ? 0 : run.position - run.firstPosition;
  const at = asked ? asked.until : run.nextStepAt;
  if (run.status === "paging" || asked) {
    const due = new Date(Math.max(at.getTime(), Date.now()));
    let upcoming = asked || !(await roundsOver(run, run.position, due)) ? run.steps[steps % run.steps.length]! : null;
    const targetOf = async (step: EscalationStep, paged: string[]): Promise<{ userId: string | null; name: string | null }> => {
      if (step.targetType === "channel") {
        const [channel] = await db.select({ name: notificationProviders.name }).from(notificationProviders).where(and(eq(notificationProviders.id, step.targetId), eq(notificationProviders.projectId, actor.project.id))).limit(1);
        return { userId: null, name: channel?.name ?? null };
      }
      const userId = (step.targetType === "user" ? step.targetId : (await scheduleTarget(run, step, due, paged)).userId) ?? null;
      return { userId, name: userId ? ((await names([userId])).get(userId) ?? null) : null };
    };
    let target = upcoming && (await targetOf(upcoming, upcoming.next ? await pagedThisRound(run, run.position) : []));
    // No next person and no step after it: the one person on call is paged again, or else the admins are.
    if (upcoming?.next && !target?.userId && (steps + 1) % run.steps.length === 0) {
      upcoming = (await onlyPerson(run, due)) && !(await roundsOver(run, run.position + 1, due)) ? run.steps[0]! : null;
      target = upcoming && (await targetOf(upcoming, []));
    }
    nextUserId = target?.userId ?? null;
    const told = !asked && run.position === 0 ? list.find((page) => page.quiet)?.person : undefined;
    next = { at: (told && (await quietUntil(run.id, told.id))) || at, type: upcoming?.targetType ?? "admins", name: target?.name ?? null };
  }
  const pagedNow = run.status === "paging" ? (list.find((page) => page.kind !== "question" && page.kind !== "fallback" && page.method !== "call" && (page.status === "sent" || page.status === "pending") && (!run.restartedAt || page.at >= run.restartedAt)) ?? null) : null;
  // Reopened since: what became of the earlier pages says nothing about now.
  const status = run.status === "exhausted" && run.openedAt < incident.openedAt ? "stopped" : run.status;
  const others = await otherIncidents({ ...scopeOf(actor), userId: actor.userId }, run.id);
  return { ok: true, paging: { status, runId: run.id, position: steps && run.position, pagedNow, ...(asked ? { question: { person: { id: asked.id, name: asked.name } } } : {}), next, pages: list, ...(others.length ? { others } : {}) }, notPaged, nextUserId };
}

const NOT_PAGING = "Nobody is being paged for this incident any more, or the page has already moved on. Refresh to see the latest.";

export async function escalateNow(actor: OnCallActor, incidentId: string, position: unknown, runId?: string): Promise<OnCallResult<object>> {
  const parsed = z.number().int().min(0).max(32_767).safeParse(position);
  if (!parsed.success) return fail("invalid", "position is required: send the one you read");
  const refused = await gate(actor, "update", { paid: false });
  if (refused) return refused;
  if (!(await escalateRun({ ...scopeOf(actor), userId: actor.userId }, incidentId, parsed.data, runId))) return fail("conflict", NOT_PAGING);
  await audit(actor, "on_call_escalated_now", "sre_incident", incidentId);
  return { ok: true };
}

export async function passTo(actor: OnCallActor, incidentId: string, userId: unknown, shown?: ShownPaging): Promise<OnCallResult<object>> {
  const parsed = uuid.safeParse(userId);
  if (!parsed.success) return fail("invalid", "Pick a person");
  const refused = await gate(actor, "update", { paid: false });
  if (refused) return refused;
  const unknown = await unknownPerson(actor, actor.project.id, [parsed.data], db);
  if (unknown) return unknown;
  const passed = await passRun({ ...scopeOf(actor), userId: actor.userId }, incidentId, parsed.data, shown);
  if (!passed) return fail("conflict", NOT_PAGING);
  if (passed === "already") return fail("conflict", "This person was already paged in this step. Pick someone else, or escalate now.");
  await audit(actor, "on_call_passed", "sre_incident", incidentId, { toUserId: parsed.data });
  return { ok: true };
}
