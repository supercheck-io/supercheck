/* ================================
   ON-CALL SCHEMA
   -------------------------------
   Who is on call (schedules, members, cover) and how an unacknowledged incident is paged (escalation policies, one run
   per open period of an incident, one delivery per person and step). Schedules belong to the
   organization and every project can use them; policies, runs and deliveries belong to a project.
=================================== */

import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, jsonb, pgTable, smallint, time, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";

import { user } from "./auth";
import { notificationProviders } from "./notification";
import { organization, projects } from "./organization";
import { sreIncidents } from "./sre";
import type { SecretEnvelope } from "@/lib/security/secret-crypto";

const uuidPk = () =>
  uuid("id")
    .primaryKey()
    .$defaultFn(() => sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).defaultNow().notNull();

export type OnCallRotation = "daily" | "weekly";
/** One step: page the target, then wait this long for someone to acknowledge before the next step. */
export type EscalationStep = {
  targetType: "schedule" | "user" | "channel"; targetId: string; waitMinutes: number;
  /** Schedule only: page the next person in turn who was not paged since the first step, not whoever is on call. */
  next?: true;
};
export type OnCallRunStatus = "paging" | "acknowledged" | "resolved" | "exhausted" | "stopped";
export type AskAgainMinutes = 30 | 60 | 120 | 240;
/** A `test` that has a run is the question "Still working on this?", see isQuestion. */
export type OnCallDeliveryKind = "page" | "fallback" | "shift" | "upcoming" | "removed" | "test";
/** `push` goes to every phone the person is signed in on, next to the email. `call` follows when nobody answers those. */
export type OnCallDeliveryMethod = "email" | "push" | "chat" | "call";
export type OnCallDeliveryStatus = "pending" | "sent" | "failed" | "cancelled" | "nobody";
/** What became of a phone call. `limit` and `plan`: none was made, the calls of the month are used up or the plan has none. */
export type OnCallCallResult = "answered" | "not_answered" | "failed" | "acknowledged" | "limit" | "plan";
export type OnCallCallKind = "page" | "test" | "verify";

export const onCallSchedules = pgTable(
  "on_call_schedules",
  {
    id: uuidPk(),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 100 }).notNull(),
    timezone: varchar("timezone", { length: 64 }).notNull(),
    rotation: varchar("rotation", { length: 10 }).$type<OnCallRotation>().notNull(),
    handoffTime: time("handoff_time").notNull(),
    /** Local date the member at position 0 starts a shift. Its weekday is the weekly handoff day. */
    anchorDate: date("anchor_date").notNull(),
    /** Who was last told they are on call, and when to look again: the end of their shift, or now after an edit. */
    announcedUserId: uuid("announced_user_id").references(() => user.id, { onDelete: "set null" }),
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    organizationNameUniqueIdx: uniqueIndex("on_call_schedules_organization_name_unique_idx").on(table.organizationId, table.name),
    announcedUserIdIdx: index("on_call_schedules_announced_user_id_idx").on(table.announcedUserId),
    nextCheckAtIdx: index("on_call_schedules_next_check_at_idx").on(table.nextCheckAt),
    rotationCheck: check("on_call_schedules_rotation_check", sql`${table.rotation} IN ('daily', 'weekly')`),
  }),
);

export const onCallScheduleMembers = pgTable(
  "on_call_schedule_members",
  {
    id: uuidPk(),
    scheduleId: uuid("schedule_id").notNull().references(() => onCallSchedules.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    position: smallint("position").notNull(),
  },
  (table) => ({
    scheduleUserUniqueIdx: uniqueIndex("on_call_schedule_members_schedule_user_unique_idx").on(table.scheduleId, table.userId),
    userIdIdx: index("on_call_schedule_members_user_id_idx").on(table.userId),
  }),
);

/** Cover: this person is on call instead of the rotation for the given time. The newest one wins where two overlap. */
export const onCallOverrides = pgTable(
  "on_call_overrides",
  {
    id: uuidPk(),
    scheduleId: uuid("schedule_id").notNull().references(() => onCallSchedules.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (table) => ({
    scheduleEndsAtIdx: index("on_call_overrides_schedule_ends_at_idx").on(table.scheduleId, table.endsAt),
    userIdIdx: index("on_call_overrides_user_id_idx").on(table.userId),
    createdByUserIdIdx: index("on_call_overrides_created_by_user_id_idx").on(table.createdByUserId),
    rangeCheck: check("on_call_overrides_range_check", sql`${table.endsAt} > ${table.startsAt}`),
  }),
);

export const escalationPolicies = pgTable(
  "escalation_policies",
  {
    id: uuidPk(),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 100 }).notNull(),
    steps: jsonb("steps").$type<EscalationStep[]>().notNull(),
    /** How often all steps run again before the project admins are emailed. */
    repeatCount: smallint("repeat_count").notNull().default(1),
    /** An acknowledged incident that is still open after this long asks "Still working on this?". Null: never. */
    askAgainMinutes: smallint("ask_again_minutes").$type<AskAgainMinutes>(),
    /** Phone people who do not answer a page. */
    callUnanswered: boolean("call_unanswered").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    projectNameUniqueIdx: uniqueIndex("escalation_policies_project_name_unique_idx").on(table.projectId, table.name),
    organizationIdIdx: index("escalation_policies_organization_id_idx").on(table.organizationId),
    stepsCheck: check("escalation_policies_steps_check", sql`jsonb_array_length(${table.steps}) BETWEEN 1 AND 5`),
    repeatCountCheck: check("escalation_policies_repeat_count_check", sql`${table.repeatCount} BETWEEN 0 AND 5`),
    askAgainMinutesCheck: check("escalation_policies_ask_again_minutes_check", sql`${table.askAgainMinutes} IN (30, 60, 120, 240)`),
  }),
);

/** One paging run per open period of an incident. The steps are copied, so editing the policy never changes a page in progress. */
export const onCallRuns = pgTable(
  "on_call_runs",
  {
    id: uuidPk(),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    incidentId: uuid("incident_id").notNull().references(() => sreIncidents.id, { onDelete: "cascade" }),
    /** Copied in SQL from the incident's reopened_at or created_at, so it matches to the microsecond. */
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    policyId: uuid("policy_id").references(() => escalationPolicies.id, { onDelete: "set null" }),
    steps: jsonb("steps").$type<EscalationStep[]>().notNull(),
    repeatCount: smallint("repeat_count").notNull(),
    callUnanswered: boolean("call_unanswered").notNull().default(false),
    status: varchar("status", { length: 15 }).$type<OnCallRunStatus>().notNull().default("paging"),
    /** Steps taken so far, counted across repeats: the next one is steps[position % steps.length]. */
    position: smallint("position").notNull().default(0),
    nextStepAt: timestamp("next_step_at", { withTimezone: true }).defaultNow().notNull(),
    acknowledgedByUserId: uuid("acknowledged_by_user_id").references(() => user.id, { onDelete: "set null" }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** Copied from the policy like the steps. */
    askAgainMinutes: smallint("ask_again_minutes").$type<AskAgainMinutes>(),
    /** When to look whether "Still working on this?" is due. Never later than that. Null: no more. */
    askAt: timestamp("ask_at", { withTimezone: true }),
    /** Set while the question waits for an answer. */
    askedAt: timestamp("asked_at", { withTimezone: true }),
    /** Nobody answered: paging began again then, and `first_position` is where. Positions are never used twice. */
    restartedAt: timestamp("restarted_at", { withTimezone: true }),
    firstPosition: smallint("first_position").notNull().default(0),
    createdAt: createdAt(),
  },
  (table) => ({
    incidentOpenedAtUniqueIdx: uniqueIndex("on_call_runs_incident_opened_at_unique_idx").on(table.incidentId, table.openedAt),
    dueIdx: index("on_call_runs_due_idx").on(table.nextStepAt).where(sql`status = 'paging'`),
    askIdx: index("on_call_runs_ask_idx").on(table.askAt).where(sql`ask_at IS NOT NULL`),
    projectCreatedAtIdx: index("on_call_runs_project_created_at_idx").on(table.projectId, table.createdAt),
    organizationIdIdx: index("on_call_runs_organization_id_idx").on(table.organizationId),
    policyIdIdx: index("on_call_runs_policy_id_idx").on(table.policyId),
    acknowledgedByUserIdIdx: index("on_call_runs_acknowledged_by_user_id_idx").on(table.acknowledgedByUserId),
    statusCheck: check("on_call_runs_status_check", sql`${table.status} IN ('paging', 'acknowledged', 'resolved', 'exhausted', 'stopped')`),
  }),
);

/** One message to one person or channel, written with the step that caused it and sent afterwards. Also the page log. */
export const onCallDeliveries = pgTable(
  "on_call_deliveries",
  {
    id: uuidPk(),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    kind: varchar("kind", { length: 10 }).$type<OnCallDeliveryKind>().notNull(),
    /** Null for shift notices and test pages. */
    runId: uuid("run_id").references(() => onCallRuns.id, { onDelete: "cascade" }),
    position: smallint("position"),
    scheduleId: uuid("schedule_id").references(() => onCallSchedules.id, { onDelete: "set null" }),
    userId: uuid("user_id").references(() => user.id, { onDelete: "set null" }),
    channelId: uuid("channel_id").references(() => notificationProviders.id, { onDelete: "set null" }),
    method: varchar("method", { length: 10 }).$type<OnCallDeliveryMethod>().notNull(),
    status: varchar("status", { length: 10 }).$type<OnCallDeliveryStatus>().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    /** When a pending message may be tried: its lease while one app sends it, then the back-off after a failure. */
    retryAt: timestamp("retry_at", { withTimezone: true }).defaultNow().notNull(),
    /** The shift a notice is about, or for `removed` the time that is no longer theirs. The start is null in notices about the current shift. */
    shiftStartsAt: timestamp("shift_starts_at", { withTimezone: true }),
    shiftEndsAt: timestamp("shift_ends_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    /** When a page on a phone rings again, as long as its step lasts. Null once the phone was told that nobody is needed any more. */
    ringAt: timestamp("ring_at", { withTimezone: true }),
    /** The page this one went out with. It had no sound of its own, unless it is more severe than that one: then it sounded and continued its group. Not a foreign key: old messages are deleted by age. */
    joinedId: uuid("joined_id"),
    /** How severe the incident was when this page went out, so a rise can sound again. */
    severity: varchar("severity", { length: 10 }).$type<"sev1" | "sev2" | "sev3" | "sev4">(),
    /** The phone provider's id of the call. */
    callId: varchar("call_id", { length: 64 }),
    callResult: varchar("call_result", { length: 15 }).$type<OnCallCallResult>(),
    createdAt: createdAt(),
  },
  (table) => ({
    dueIdx: index("on_call_deliveries_due_idx").on(table.retryAt).where(sql`status = 'pending'`),
    ringIdx: index("on_call_deliveries_ring_idx").on(table.ringAt).where(sql`ring_at IS NOT NULL`),
    runIdIdx: index("on_call_deliveries_run_id_idx").on(table.runId),
    projectCreatedAtIdx: index("on_call_deliveries_project_created_at_idx").on(table.projectId, table.createdAt),
    createdAtIdx: index("on_call_deliveries_created_at_idx").on(table.createdAt),
    organizationIdIdx: index("on_call_deliveries_organization_id_idx").on(table.organizationId),
    scheduleIdIdx: index("on_call_deliveries_schedule_id_idx").on(table.scheduleId),
    userIdIdx: index("on_call_deliveries_user_id_idx").on(table.userId),
    channelIdIdx: index("on_call_deliveries_channel_id_idx").on(table.channelId),
    kindCheck: check("on_call_deliveries_kind_check", sql`${table.kind} IN ('page', 'fallback', 'shift', 'upcoming', 'removed', 'test')`),
    methodCheck: check("on_call_deliveries_method_check", sql`${table.method} IN ('email', 'push', 'chat', 'call')`),
    statusCheck: check("on_call_deliveries_status_check", sql`${table.status} IN ('pending', 'sent', 'failed', 'cancelled', 'nobody')`),
    callResultCheck: check("on_call_deliveries_call_result_check", sql`${table.callResult} IN ('answered', 'not_answered', 'failed', 'acknowledged', 'limit', 'plan')`),
  }),
);

/** Where Supercheck may phone someone. Only they can read or change it, and only calls to a verified number are made. */
export const onCallPhoneNumbers = pgTable("on_call_phone_numbers", {
  userId: uuid("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  number: jsonb("number").$type<SecretEnvelope>().notNull(),
  lastDigits: varchar("last_digits", { length: 2 }).notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  /** Keyed hash of the code that was read out last. Null once it was used. */
  codeHash: varchar("code_hash", { length: 64 }),
  codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
  codeAttempts: smallint("code_attempts").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Every call that was started, one row for each time a phone was dialled. The limits count these, so removing a number, a project or a page does not reset them. */
export const onCallCalls = pgTable(
  "on_call_calls",
  {
    id: uuidPk(),
    organizationId: uuid("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => user.id, { onDelete: "set null" }),
    /** Null for a call that someone asked for on their own number. */
    deliveryId: uuid("delivery_id").references(() => onCallDeliveries.id, { onDelete: "set null" }),
    kind: varchar("kind", { length: 10 }).$type<OnCallCallKind>().notNull(),
    /** Keyed hash, for the limit per number. Not kept for pages. */
    numberHash: varchar("number_hash", { length: 64 }),
    /** Hash of the secret in the address the provider calls back. */
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    /** What the call was about: pressing 1 acknowledges these. */
    incidents: jsonb("incidents").$type<Array<{ incidentId: string; runId: string }>>().notNull().default([]),
    /** The provider did not take it, so it is not counted for the month. */
    refused: boolean("refused").notNull().default(false),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => ({
    tokenHashUniqueIdx: uniqueIndex("on_call_calls_token_hash_unique_idx").on(table.tokenHash),
    organizationStartedAtIdx: index("on_call_calls_organization_started_at_idx").on(table.organizationId, table.startedAt),
    userStartedAtIdx: index("on_call_calls_user_started_at_idx").on(table.userId, table.startedAt),
    numberStartedAtIdx: index("on_call_calls_number_started_at_idx").on(table.numberHash, table.startedAt),
    startedAtIdx: index("on_call_calls_started_at_idx").on(table.startedAt),
    deliveryIdIdx: index("on_call_calls_delivery_id_idx").on(table.deliveryId),
    kindCheck: check("on_call_calls_kind_check", sql`${table.kind} IN ('page', 'test', 'verify')`),
  }),
);
