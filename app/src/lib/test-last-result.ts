import { sql } from "drizzle-orm";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { runSaysNothingSql } from "@/lib/run-status-filter";
import { db } from "@/utils/db";

/**
 * shortcut: a test that none of a job's or monitor's latest runs (this many) says anything about shows no result; store
 * each test's last result when that hides one.
 */
const RECENT_RUNS = 20;
/** Two full checks of a monitor in the 50 locations it may have; each location is a row. */
const RECENT_CHECK_ROWS = 100;
/** Stopped at its time limit; the worker writes this. A test it cut off cannot be told from one that failed. */
const TIMED_OUT = "^Execution timed out after [0-9]+ms";

export type TestLastResult = {
  /** Jobs and synthetic monitors that use the test now, by name; empty for a viewer who may not see them. */
  jobs: string[];
  monitors: string[];
  /** False when no job and no monitor uses the test. */
  used: boolean;
  /** Of the latest finished job run or monitor check that used the test. Null: there is none. */
  latest: {
    /** `unknown`: it did not record a result for this test. */
    outcome: "passed" | "failed" | "unknown";
    at: string;
    /** Where to open it; null for a viewer who may not. */
    href: string | null;
  } | null;
};

type Row = {
  test_id: string;
  jobs: string[] | null;
  monitors: string[] | null;
  outcome: "passed" | "failed" | "unknown" | null;
  at: Date | string | null;
  run_id: string | null;
  monitor_id: string | null;
};

/**
 * Who uses each test, and its latest result there, in one query. Playground runs do not count. Names and links are
 * left out for what the viewer may not open.
 */
export async function loadTestLastResults(
  scope: { organizationId: string; projectId: string },
  testIds: string[],
  may: { viewJobs: boolean; viewRuns: boolean; viewMonitors: boolean },
): Promise<Map<string, TestLastResult>> {
  if (testIds.length === 0) return new Map();
  const ids = sql`array[${sql.join(testIds.map((id) => sql`${id}`), sql`, `)}]`;
  const rows = await db.execute<Row>(sql`
    with job_uses as materialized (
      select jt.test_case_id as test_id, j.id, j.name, j.job_type
      from job_tests jt
      join jobs j on j.id = jt.job_id
      where jt.test_case_id = any(${ids}::uuid[])
        and j.project_id = ${scope.projectId} and j.organization_id = ${scope.organizationId}
        and ${liveJob("j")}
    ), monitor_uses as materialized (
      select m.config->>'testId' as test_id, m.id, m.name
      from monitors m
      where m.project_id = ${scope.projectId} and m.organization_id = ${scope.organizationId}
        and m.type = 'synthetic_test' and m.config->>'testId' = any(${ids}::text[])
        and ${liveMonitor("m")}
    ), recent_runs as materialized (
      select u.job_type, u.test_ids, run.id, run.status, run.error_details, coalesce(run.completed_at, run.created_at) as at,
        run.metadata->'testStatuses' as statuses, run.metadata->'testsNotRun' as not_run,
        (select k.test_id from k6_performance_runs k where k.run_id = run.id limit 1) as k6_test_id
      from (select id, job_type, array_agg(test_id) as test_ids from job_uses group by id, job_type) u
      -- Picks the runs first: their metadata is large, so it is read for these only, and once per job.
      cross join lateral (
        select runs.id
        from runs
        where runs.job_id = u.id and runs.project_id = ${scope.projectId}
          and runs.status in ('passed', 'failed', 'error')
          and not ${runSaysNothingSql(sql`runs.error_details`)}
        order by runs.created_at desc
        limit ${RECENT_RUNS}
      ) picked
      join runs run on run.id = picked.id
    ), results as (
      select test_id::text as test_id,
        case
          when recent.job_type = 'k6' then
            -- A k6 run that is stopped or cannot start ends in 'error'.
            case when recent.k6_test_id is not null and recent.status <> 'error' then recent.status else 'unknown' end
          when recent.statuses->>test_id::text = 'passed' then 'passed'
          -- A script without a test is stored as failed, but it did not run.
          when recent.statuses->>test_id::text = 'failed'
            and not coalesce(recent.not_run ? test_id::text, false)
            and coalesce(recent.error_details, '') !~ ${TIMED_OUT} then 'failed'
          else 'unknown'
        end as outcome,
        recent.at, recent.id as run_id, null::uuid as monitor_id
      from recent_runs recent
      cross join unnest(recent.test_ids) as test_id
      -- The run had other tests, not this one: it joined the job later.
      where case
        when recent.job_type = 'k6' then recent.k6_test_id is null or recent.k6_test_id = test_id
        when jsonb_typeof(recent.statuses) = 'object' then recent.statuses = '{}'::jsonb or recent.statuses ? test_id::text
        else true
      end
      union all
      select u.test_id, r.outcome, r.at, null::uuid, u.id
      from monitor_uses u
      cross join lateral (
        -- One check has a result per location; it failed when the test failed in any of them.
        select max(recent.checked_at) as at,
          case
            when bool_or(recent.status = 'down' and coalesce(recent.details->>'errorMessage', '') !~ ${TIMED_OUT}) then 'failed'
            when bool_and(recent.status = 'up') then 'passed'
            else 'unknown'
          end as outcome
        from (
          select mr.id, mr.status, mr.details, mr.checked_at, mr.execution_group_id, mr.test_execution_id
          from monitor_results mr
          where mr.monitor_id = u.id
          order by mr.checked_at desc
          limit ${RECENT_CHECK_ROWS}
        ) recent
        -- The execution id starts with the test's id. Without one no test ran, and another one is the monitor's earlier test.
        where left(recent.test_execution_id, 36) = u.test_id
          -- Other locations of this check still run; past the deadline what is there counts.
          and not exists (
            select 1 from monitor_cycles c
            where c.id = recent.execution_group_id and c.status = 'open' and c.deadline_at > now()
          )
        group by coalesce(recent.execution_group_id, recent.id::text)
        order by 1 desc
        limit 1
      ) r
    )
    select t.id as test_id, latest.outcome, latest.at, latest.run_id, latest.monitor_id, used_jobs.names as jobs, used_monitors.names as monitors
    from unnest(${ids}::text[]) as t(id)
    left join (select distinct on (test_id) * from results order by test_id, at desc) latest on latest.test_id = t.id
    left join (select test_id::text as test_id, json_agg(name order by lower(name)) as names from job_uses group by test_id) used_jobs on used_jobs.test_id = t.id
    left join (select test_id, json_agg(name order by lower(name)) as names from monitor_uses group by test_id) used_monitors on used_monitors.test_id = t.id
  `);
  return new Map(
    rows.map((row) => [
      row.test_id,
      {
        jobs: may.viewJobs ? (row.jobs ?? []) : [],
        monitors: may.viewMonitors ? (row.monitors ?? []) : [],
        used: Boolean(row.jobs || row.monitors),
        latest: row.outcome && row.at ? {
          outcome: row.outcome,
          at: new Date(row.at).toISOString(),
          href: row.run_id ? (may.viewRuns ? `/runs/${row.run_id}` : null) : may.viewMonitors ? `/monitors/${row.monitor_id}` : null,
        } : null,
      },
    ]),
  );
}
