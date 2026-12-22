/* ================================
   JOB SCHEMA
   -------------------------------
   Tables for job definitions, execution runs, and job-test relationships
=================================== */

import {
  integer,
  pgTable,
  text,
  varchar,
  primaryKey,
  timestamp,
  jsonb,
  uuid,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-zod";
import { z } from "zod";
import { organization, projects } from "./organization";
import { user } from "./auth";
import { tests } from "./test";
import type {
  JobType,
  JobStatus,
  JobTrigger,
  TestRunStatus,
  ArtifactPaths,
  AlertConfig,
  K6Location,
} from "./types";

/**
 * Defines scheduled or on-demand jobs that run a collection of tests.
 */
export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    organizationId: uuid("organization_id").references(() => organization.id, {
      onDelete: "cascade",
    }),
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    createdByUserId: uuid("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    jobType: varchar("job_type", { length: 20 })
      .$type<JobType>()
      .notNull()
      .default("playwright"),
    cronSchedule: varchar("cron_schedule", { length: 100 }),
    status: varchar("status", { length: 50 })
      .$type<JobStatus>()
      .notNull()
      .default("pending"),
    alertConfig: jsonb("alert_config").$type<AlertConfig>(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    scheduledJobId: varchar("scheduled_job_id", { length: 255 }),
    // Set when deletion is requested: the job is hidden, unscheduled and refuses new runs while the purge worker removes it.
    deletingAt: timestamp("deleting_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
  },
  (table) => ({
    // Partial: only rows being deleted, so the sweeper finds them without scanning the table.
    deletingIdx: index("jobs_deleting_idx").on(table.id).where(sql`deleting_at IS NOT NULL`),
    // Index on organization_id for listing organization jobs
    organizationIdIdx: index("jobs_organization_id_idx").on(
      table.organizationId
    ),
    // Composite index on project_id and status for filtered queries
    projectStatusIdx: index("jobs_project_status_idx").on(
      table.projectId,
      table.status
    ),
    // Index on status for status-based queries
    statusIdx: index("jobs_status_idx").on(table.status),
    // Index on next_run_at for scheduling queries
    nextRunAtIdx: index("jobs_next_run_at_idx").on(table.nextRunAt),
    // Index on created_at for sorting/pagination
    createdAtIdx: index("jobs_created_at_idx").on(table.createdAt),
    jobsCreatedByUserIdIdx: index("jobs_created_by_user_id_idx").on(table.createdByUserId),
    // Atomic backstop for the app's duplicate-name check; a job being deleted frees its name.
    projectLowerNameUnique: uniqueIndex("jobs_project_lower_name_idx").on(table.projectId, sql`lower(normalize(btrim(${table.name}, E' \\t\\r\\n'), NFC))`).where(sql`deleting_at IS NULL`),
    jobsOrganizationIdRequired: check("jobs_organization_id_required_check", sql`organization_id IS NOT NULL`),
    jobsProjectIdRequired: check("jobs_project_id_required_check", sql`project_id IS NOT NULL`),
    jobsJobTypeCheck: check("jobs_job_type_check", sql`${table.jobType} IN ('playwright', 'k6')`),
    jobsStatusCheck: check("jobs_status_check", sql`${table.status} IN ('pending', 'running', 'passed', 'failed', 'error')`),
  })
);

/**
 * A join table linking jobs to the tests they include.
 */
export const jobTests = pgTable(
  "job_tests",
  {
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    testId: uuid("test_case_id")
      .notNull()
      .references(() => tests.id, { onDelete: "cascade" }),
    orderPosition: integer("order_position"),
  },
  (table) => ({
    pk: primaryKey({
      name: "job_test_cases_pk",
      columns: [table.jobId, table.testId],
    }),
    jobTestsTestCaseIdIdx: index("job_tests_test_case_id_idx").on(table.testId),
  })
);

/**
 * Records the execution history and results of a job run.
 */
export const runs = pgTable(
  "runs",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => sql`uuidv7()`),
    // NO ACTION on purpose: job deletion removes runs and their S3 objects first (lib/resource-deletion/job.ts).
    jobId: uuid("job_id").references(() => jobs.id),
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    status: varchar("status", { length: 50 })
      .$type<TestRunStatus>()
      .notNull()
      .default("running"),
    durationMs: integer("duration_ms"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),

    // Artifact URLs (S3 references)
    reportS3Url: text("report_s3_url"),
    logsS3Url: text("logs_s3_url"),
    videoS3Url: text("video_s3_url"),
    screenshotsS3Path: text("screenshots_s3_path"),

    // Legacy artifact paths (for backward compatibility)
    artifactPaths: jsonb("artifact_paths").$type<ArtifactPaths>(),
    logs: text("logs"),

    // Location for k6 tests
    location: varchar("location", { length: 50 }).$type<K6Location>(),

    // Metadata for additional context
    metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}),

    errorDetails: text("error_details"),
    trigger: varchar("trigger", { length: 50 })
      .$type<JobTrigger>()
      .notNull()
      .default("manual"),
    // Who started the run: the user for manual and CLI runs, the key owner for trigger-key runs, null for schedules.
    triggeredByUserId: uuid("triggered_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => ({
    triggeredByIdx: index("runs_triggered_by_user_id_idx").on(table.triggeredByUserId).where(sql`${table.triggeredByUserId} IS NOT NULL`),
    // Composite index on job_id and status for filtered queries
    jobStatusIdx: index("runs_job_status_idx").on(table.jobId, table.status),
    // Index on status for status-based queries
    statusIdx: index("runs_status_idx").on(table.status),
    // Index on created_at for sorting/pagination (descending for recent first)
    createdAtIdx: index("runs_created_at_idx").on(table.createdAt),
    // Index on completed_at for completed runs queries
    completedAtIdx: index("runs_completed_at_idx").on(table.completedAt),
    // Composite index on project_id and created_at for sorted project queries
    projectCreatedAtIdx: index("runs_project_created_at_idx").on(
      table.projectId,
      table.createdAt
    ),
    // Newest runs of a project, in the runs list's order; built CONCURRENTLY by migration 0112.
    projectRecentIdx: index("runs_project_recent_idx").on(
      table.projectId,
      sql`(coalesce(${table.startedAt}, ${table.createdAt})) DESC`,
      table.id.desc().nullsFirst()
    ),
    // PERFORMANCE: Index on started_at for dashboard date range queries
    startedAtIdx: index("runs_started_at_idx").on(table.startedAt),
    // Playground runs are found by metadata.testId; built CONCURRENTLY by migration 0054.
    runsMetadataTestIdIdx: index("runs_metadata_test_id_created_at_idx").on(sql`(${table.metadata}->>'testId')`, table.createdAt.desc().nullsFirst()),
    // Latest run of a job for the jobs list; built CONCURRENTLY by migration 0113.
    runsJobStartedIdx: index("runs_job_started_idx").on(table.jobId, table.startedAt.desc().nullsLast()),
    runsJobCreatedIdx: index("runs_job_created_idx").on(table.jobId, table.createdAt.desc().nullsFirst()),
    runsProjectIdRequired: check("runs_project_id_required_check", sql`project_id IS NOT NULL`),
    runsStatusCheck: check("runs_status_check", sql`${table.status} IN ('running', 'passed', 'failed', 'error', 'blocked', 'queued')`),
    runsTriggerCheck: check("runs_trigger_check", sql`${table.trigger} IN ('manual', 'remote', 'schedule')`),
  })
);

// Zod schemas for jobs
export const jobsInsertSchema = createInsertSchema(jobs);
export const jobsUpdateSchema = createUpdateSchema(jobs);
export const jobsSelectSchema = createSelectSchema(jobs);

// Zod schemas for runs
export const runsInsertSchema = createInsertSchema(runs);
export const runsSelectSchema = createSelectSchema(runs);
export type Run = z.infer<typeof runsSelectSchema>;
