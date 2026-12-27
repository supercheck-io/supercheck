import { drizzle } from 'drizzle-orm/pg-proxy';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { DbService, isTransientDbError } from './db.service';

describe('run status updates', () => {
  it('only lets an active run receive a late terminal result', async () => {
    const where = jest.fn(async (_condition: SQL) => undefined);
    const database = { update: () => ({ set: () => ({ where }) }) };
    const service = new DbService(database as never, {} as never);
    await service.updateRunStatus('run-id', 'passed', '1s');
    const query = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
    expect(query.sql).toContain('"runs"."status" in');
    expect(query.params).toEqual(['run-id', 'queued', 'running']);
  });
});

describe('blocked runs', () => {
  it('stamp completedAt like every other terminal status', async () => {
    const set = jest.fn((_data: Record<string, unknown>) => ({
      where: async () => undefined,
    }));
    const database = { update: () => ({ set }) };
    const service = new DbService(database as never, {} as never);
    await service.updateRunStatus('run-id', 'blocked', '0', 'Spending cap');
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'blocked',
        completedAt: expect.any(Date),
      }),
    );
    expect(set.mock.calls[0][0]).not.toHaveProperty('durationMs');
  });
});

describe('a result whose save had to wait', () => {
  it('is dated when the run ended', async () => {
    const set = jest.fn((_data: Record<string, unknown>) => ({
      where: async () => undefined,
    }));
    const service = new DbService(
      { update: () => ({ set }) } as never,
      {} as never,
    );
    const ended = new Date('2026-01-01T00:00:00Z');
    await service.updateRunStatus(
      'run-id',
      'passed',
      '1s',
      undefined,
      undefined,
      undefined,
      ended,
    );
    expect(set.mock.calls[0][0].completedAt).toBe(ended);
  });
});

describe('error details', () => {
  it('replace NUL characters, so a test error that holds one still saves the final status', async () => {
    const set = jest.fn((_data: Record<string, unknown>) => ({
      where: async () => undefined,
    }));
    const service = new DbService(
      { update: () => ({ set }) } as never,
      {} as never,
    );
    await service.updateRunStatus('run-id', 'failed', '1s', 'bad \u0000 byte');
    expect(set.mock.calls[0][0].errorDetails).toBe('bad \uFFFD byte');
  });
});

describe('blocked run duration', () => {
  it('records no queue-time duration for a run that never executed', async () => {
    const set = jest.fn((_data: Record<string, unknown>) => ({
      where: async () => undefined,
    }));
    const select = jest.fn();
    const database = { update: () => ({ set }), select };
    const service = new DbService(database as never, {} as never);
    await service.updateRunStatus('run-id', 'blocked');
    expect(select).not.toHaveBeenCalled();
    expect(set.mock.calls[0][0]).not.toHaveProperty('durationMs');
  });
});

describe('getJobAlertStreakState', () => {
  it('adds channel-free claims to the busiest provider and keeps the latest time', async () => {
    const last = new Date('2026-01-01T00:02:00Z');
    const query = jest.fn().mockResolvedValue({
      rows: [
        [false, 2, last],
        [false, 1, new Date(0)],
        [true, 1, last],
      ],
    });
    const service = new DbService(drizzle(query) as never, {} as never);
    expect(await service.getJobAlertStreakState('job-id')).toEqual({
      sent: 3,
      lastSentAt: last,
    });
    query.mockResolvedValueOnce({ rows: [[true, 0, null]] });
    expect(await service.getJobAlertStreakState('job-id')).toEqual({
      sent: 0,
      lastSentAt: null,
    });
  });

  it('releases just the incident marker on the claimed job run', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const service = new DbService(drizzle(query) as never, {} as never);
    await service.releaseJobIncident('job-id', 'run-id');
    const [statement, params] = query.mock.calls[0];
    expect(statement).toContain(`"metadata" - 'jobIncidentClaimed'`);
    expect(statement).toContain('"runs"."job_id" = $1 and "runs"."id" = $2');
    expect(params).toEqual(['job-id', 'run-id']);
  });

  it('excludes incident claims with failure or timeout rows for the same job and run', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const service = new DbService(drizzle(query) as never, {} as never);
    await service.getJobAlertStreakState('job-id');
    const [statement, params] = query.mock.calls[0];
    const exclusion = statement.split(/not exists/i)[1];
    expect(exclusion).toContain('"alert_history"."run_id" = "runs"."id"');
    expect(exclusion).toContain('"alert_history"."job_id" = "runs"."job_id"');
    const placeholders = exclusion.match(
      /"alert_history"\."type" in \(\$(\d+), \$(\d+)\)/i,
    );
    expect(
      placeholders?.slice(1).map((index: string) => params[Number(index) - 1]),
    ).toEqual(['job_failed', 'job_timeout']);
  });

  it('flags unknown history when the alert history cannot be read', async () => {
    const database = {
      select: () => {
        throw new Error('db down');
      },
    };
    const service = new DbService(database as never, {} as never);
    jest.spyOn(service['logger'], 'error').mockImplementation(() => undefined);
    expect(await service.getJobAlertStreakState('job-id')).toEqual({
      sent: 0,
      lastSentAt: null,
      unknown: true,
    });
  });
});

describe('storeReportMetadata', () => {
  const metadata = {
    entityId: 'test-id',
    entityType: 'test',
    reportPath: 'test-id/report',
    status: 'passed',
    s3Url: 's3://bucket/test-id',
  } as const;
  const transient = () =>
    Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('could not serialize access'), {
        code: '40001',
      }),
    });

  function setup(failures: Error[]) {
    const values = jest.fn(() => ({
      onConflictDoUpdate: async () => undefined,
    }));
    const tx = { insert: () => ({ values }) };
    const transaction = jest.fn(async (fn: (t: typeof tx) => Promise<void>) => {
      const failure = failures.shift();
      if (failure) throw failure;
      await fn(tx);
    });
    const service = new DbService({ transaction } as never, {} as never);
    const error = jest
      .spyOn(service['logger'], 'error')
      .mockImplementation(() => undefined);
    jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
    return { service, transaction, values, error };
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('retries a transient failure and persists the passed status once', async () => {
    const { service, transaction, values, error } = setup([transient()]);
    const done = service.storeReportMetadata(metadata);
    await jest.advanceTimersByTimeAsync(250);
    await expect(done).resolves.toBeUndefined();
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(values).toHaveBeenCalledTimes(1);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: 'test-id', status: 'passed' }),
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps trying while the database is away for up to a minute', async () => {
    const { service, values, error } = setup(
      Array.from({ length: 12 }, transient),
    );
    const done = service.storeReportMetadata(metadata);
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(done).resolves.toBeUndefined();
    expect(values).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it('stops after a minute, logs an error and does not throw', async () => {
    const { service, values, error } = setup(
      Array.from({ length: 100 }, transient),
    );
    const done = service.storeReportMetadata(metadata);
    await jest.advanceTimersByTimeAsync(61_000);
    await expect(done).resolves.toBeUndefined();
    expect(values).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Error storing report metadata for test/test-id:',
      ),
      expect.anything(),
    );
  });

  it('does not retry a non-transient error', async () => {
    const { service, transaction, error } = setup([
      Object.assign(new Error('null value'), { code: '23502' }),
    ]);
    await expect(
      service.storeReportMetadata(metadata),
    ).resolves.toBeUndefined();
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('null value'),
      expect.anything(),
    );
  });

  it('classifies connection errors as transient', () => {
    expect(isTransientDbError({ code: 'CONNECTION_CLOSED' })).toBe(true);
    expect(isTransientDbError({ code: '08006' })).toBe(true);
    expect(isTransientDbError(new Error('boom'))).toBe(false);
  });
});

describe('failRunUnlessCancelled', () => {
  function setup(failed: { id: string; jobId: string | null }[]) {
    const returning = jest.fn(async () => failed);
    const database = {
      update: () => ({ set: () => ({ where: () => ({ returning }) }) }),
    };
    const service = new DbService(database as never, {} as never);
    const sync = jest
      .spyOn(service, 'syncJobStatusFromRuns')
      .mockResolvedValue(undefined);
    const finalize = jest
      .spyOn(service, 'finalizeCancelledRun')
      .mockResolvedValue(false);
    const error = jest
      .spyOn(service['logger'], 'error')
      .mockImplementation(() => undefined);
    return { service, sync, finalize, error };
  }

  it('settles the job status once the run is failed', async () => {
    const { service, sync, finalize } = setup([
      { id: 'run-id', jobId: 'job-id' },
    ]);
    await service.failRunUnlessCancelled('run-id', 'Kubernetes unreachable');
    expect(sync).toHaveBeenCalledWith('job-id');
    expect(finalize).not.toHaveBeenCalled();
  });

  it('skips the job sync for a run without a job', async () => {
    const { service, sync } = setup([{ id: 'run-id', jobId: null }]);
    await service.failRunUnlessCancelled('run-id', 'reason');
    expect(sync).not.toHaveBeenCalled();
  });

  it('logs a failed job sync without throwing, since the run is already failed', async () => {
    const { service, sync, error } = setup([{ id: 'run-id', jobId: 'job-id' }]);
    sync.mockRejectedValueOnce(new Error('db down'));
    await expect(
      service.failRunUnlessCancelled('run-id', 'reason'),
    ).resolves.toBe(true);
    expect(error).toHaveBeenCalled();
  });

  it('finalizes a cancelled run instead, which syncs the job itself', async () => {
    const { service, sync, finalize } = setup([]);
    await service.failRunUnlessCancelled('run-id', 'reason');
    expect(finalize).toHaveBeenCalledWith('run-id');
    expect(sync).not.toHaveBeenCalled();
  });
});

describe('settleJobsWithoutActiveRuns', () => {
  it('recomputes each running job that has no active run, bounded by the limit', async () => {
    const limit = jest.fn(async () => [{ id: 'job-a' }, { id: 'job-b' }]);
    const where = jest.fn((_condition: SQL) => ({ limit }));
    const database = { select: () => ({ from: () => ({ where }) }) };
    const service = new DbService(database as never, {} as never);
    const sync = jest
      .spyOn(service, 'syncJobStatusFromRuns')
      .mockResolvedValue(undefined);
    expect(await service.settleJobsWithoutActiveRuns(25)).toBe(2);
    expect(limit).toHaveBeenCalledWith(25);
    expect(sync.mock.calls).toEqual([['job-a'], ['job-b']]);
    const query = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
    expect(query.sql).toContain('"jobs"."status" = $1');
    expect(query.sql).toContain('NOT EXISTS');
    expect(query.params).toEqual(['running']);
  });

  it('keeps settling the batch when one job fails', async () => {
    const limit = jest.fn(async () => [{ id: 'job-a' }, { id: 'job-b' }]);
    const database = {
      select: () => ({ from: () => ({ where: () => ({ limit }) }) }),
    };
    const service = new DbService(database as never, {} as never);
    jest.spyOn(service['logger'], 'error').mockImplementation(() => undefined);
    const sync = jest
      .spyOn(service, 'syncJobStatusFromRuns')
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce(undefined);
    expect(await service.settleJobsWithoutActiveRuns()).toBe(1);
    expect(sync.mock.calls).toEqual([['job-a'], ['job-b']]);
  });
});

describe('updateRequirementCoverageSnapshot', () => {
  it('writes the snapshot as one upsert on requirement_id, never read-then-write', async () => {
    const onConflictDoUpdate = jest.fn(async () => undefined);
    const values = jest.fn(() => ({ onConflictDoUpdate }));
    const database = {
      select: jest.fn(),
      update: jest.fn(),
      insert: jest.fn(() => ({ values })),
    };
    const service = new DbService(database as never, {} as never);
    await service.updateRequirementCoverageSnapshot('req-1', 'org', {
      status: 'covered',
      linkedTestCount: 2,
      passedTestCount: 2,
      failedTestCount: 0,
    });
    expect(database.select).not.toHaveBeenCalled();
    expect(database.update).not.toHaveBeenCalled();
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ requirementId: 'req-1', status: 'covered' }),
    );
    const { target, set } = (
      onConflictDoUpdate.mock.calls as unknown as [
        { target: { name: string }; set: Record<string, unknown> },
      ][]
    )[0][0];
    expect(target.name).toBe('requirement_id');
    expect(set).toEqual(
      expect.objectContaining({ status: 'covered', linkedTestCount: 2 }),
    );
  });
});
