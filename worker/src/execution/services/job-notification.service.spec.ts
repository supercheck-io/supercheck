import { Logger } from '@nestjs/common';
import {
  isFailureAlertStreak,
  JobNotificationService,
  maxFailureAlertStreak,
} from './job-notification.service';
import { RUN_CANCELLATION_MARKER } from '../../common/services/cancellation.service';
import { CLOUD_JOB_FAILURE_REASON } from '../../common/run-failure-reason';
import * as runCallback from './run-callback';
import { SUMMARY_UNREADABLE_ERROR } from '../../k6/services/k6-execution.service';
import { REPORT_UNREADABLE_ERROR } from './execution.service';

jest.mock('execa', () => ({ execa: jest.fn() }));

describe('JobNotificationService', () => {
  function createService() {
    const dbService: Record<string, jest.Mock> = {
      getJobById: jest.fn().mockResolvedValue({
        id: 'job-1',
        name: 'Checkout smoke test',
        projectId: 'project-1',
        alertConfig: {
          enabled: true,
          notificationProviders: ['provider-1', 'provider-2'],
          failureThreshold: 1,
          recoveryThreshold: 1,
          alertOnFailure: true,
          alertOnSuccess: true,
          alertOnTimeout: true,
          customMessage: undefined,
        },
      }),
      getNotificationProviders: jest.fn().mockResolvedValue([
        { id: 'provider-1', type: 'webhook', config: {} },
        { id: 'provider-2', type: 'webhook', config: {} },
      ]),
      getProjectById: jest.fn().mockResolvedValue({ name: 'Prod' }),
      getRecentRunsForJob: jest.fn().mockResolvedValue([]),
      getJobAlertStreakState: jest
        .fn()
        .mockResolvedValue({ sent: 0, lastSentAt: null }),
      saveAlertHistory: jest
        .fn()
        .mockResolvedValueOnce({ id: 'history-1', status: 'sent' })
        .mockResolvedValueOnce({ id: 'history-2', status: 'failed' }),
      // Like the real claim: reserve a row per provider when the gate still allows the alert.
      releaseJobIncident: jest.fn().mockResolvedValue(undefined),
      claimJobIncident: jest.fn().mockResolvedValue(true),
      claimJobAlertSlots: jest.fn(
        async (input: {
          providerIds: string[];
          shouldAlert: (state: unknown) => boolean;
        }) =>
          input.shouldAlert(await dbService.getJobAlertStreakState())
            ? new Map(input.providerIds.map((id) => [id, `row-${id}`]))
            : new Map<string, string>(),
      ),
      finishJobAlert: jest.fn().mockResolvedValue(undefined),
      getOpenJobPages: jest.fn().mockResolvedValue(new Set<string>()),
      clearPendingJobAlert: jest.fn().mockResolvedValue(undefined),
    };
    const notificationService = {
      sendNotificationToMultipleProviders: jest.fn().mockResolvedValue({
        success: 1,
        failed: 1,
        results: [
          { provider: { id: 'provider-1' }, success: true, error: null },
          {
            provider: { id: 'provider-2' },
            success: false,
            error: 'failed',
            deliveryMetadata: {
              version: 1,
              provider: { id: 'provider-2', type: 'webhook' },
              source: {
                alertType: 'job_failed',
                targetType: 'job',
                targetId: 'job-1',
                projectId: 'project-1',
                jobId: 'job-1',
                runId: 'run-1',
              },
              delivery: {
                status: 'failed',
                sentAt: '2026-06-28T00:00:00.000Z',
              },
            },
          },
        ],
      }),
    };
    const sreAlertTriageQueueService = {
      enqueueAlertHistoryRows: jest.fn().mockResolvedValue(undefined),
      enqueueSourceFailure: jest.fn().mockResolvedValue(true),
      enqueueSourceRecovery: jest.fn().mockResolvedValue(true),
    };

    const service = new JobNotificationService(
      dbService as never,
      notificationService as never,
      sreAlertTriageQueueService as never,
    );

    return {
      service,
      dbService,
      notificationService,
      sreAlertTriageQueueService,
    };
  }

  it.each([
    ['no channel', [], 'failed', 'job_failed'],
    ['a deleted channel', ['deleted'], 'error', 'job_failed'],
    ['a disabled channel', ['disabled'], 'timeout', 'job_timeout'],
  ] as const)(
    'signals an incident at the threshold with %s',
    async (_, ids, finalStatus, type) => {
      const {
        service,
        dbService,
        notificationService,
        sreAlertTriageQueueService,
      } = createService();
      const completedAt = new Date();
      dbService.getJobById.mockResolvedValue({
        name: 'Checkout',
        alertConfig: {
          enabled: true,
          notificationProviders: ids,
          failureThreshold: 2,
          recoveryThreshold: 1,
          alertOnFailure: finalStatus !== 'timeout',
          alertOnTimeout: true,
        },
      });
      dbService.getNotificationProviders.mockResolvedValue([]);
      const run = {
        jobId: 'job-1',
        runId: 'run-1',
        finalStatus,
        durationSeconds: 42,
        results: [],
      };
      await service.handleJobNotifications(run);
      expect(
        sreAlertTriageQueueService.enqueueSourceFailure,
      ).not.toHaveBeenCalled();
      dbService.getRecentRunsForJob.mockResolvedValue([
        { id: 'run-1', status: 'failed', completedAt },
        { id: 'previous', status: 'failed' },
      ]);
      await service.handleJobNotifications(run);
      expect(
        sreAlertTriageQueueService.enqueueSourceFailure,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceType: 'job',
          sourceId: 'job-1',
          type,
          firedAt: completedAt.toISOString(),
        }),
      );
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
      expect(dbService.claimJobAlertSlots).not.toHaveBeenCalled();
    },
  );

  it.each([
    null,
    undefined,
    { enabled: false, incidentEnabled: true },
    { enabled: true, incidentEnabled: false },
  ])(
    'does not signal a failure with inactive settings %j',
    async (alertConfig) => {
      const { service, dbService, sreAlertTriageQueueService } =
        createService();
      dbService.getJobById.mockResolvedValue({ alertConfig });
      dbService.getNotificationProviders.mockResolvedValue([]);
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'r',
        finalStatus: 'failed',
        durationSeconds: 1,
      });
      expect(dbService.claimJobIncident).not.toHaveBeenCalled();
      expect(
        sreAlertTriageQueueService.enqueueSourceFailure,
      ).not.toHaveBeenCalled();
    },
  );

  it('signals recovery at the pass threshold without a channel', async () => {
    const {
      service,
      dbService,
      notificationService,
      sreAlertTriageQueueService,
    } = createService();
    (await dbService.getJobById()).alertConfig.recoveryThreshold = 2;
    dbService.getNotificationProviders.mockResolvedValue([]);
    const pass = {
      jobId: 'job-1',
      runId: 'pass',
      finalStatus: 'passed' as const,
      durationSeconds: 1,
    };
    dbService.getRecentRunsForJob.mockResolvedValueOnce([{ status: 'failed' }]);
    await service.handleJobNotifications(pass);
    expect(
      sreAlertTriageQueueService.enqueueSourceRecovery,
    ).not.toHaveBeenCalled();
    dbService.getRecentRunsForJob.mockResolvedValueOnce([
      { status: 'passed' },
      { status: 'failed' },
    ]);
    await service.handleJobNotifications(pass);
    expect(
      sreAlertTriageQueueService.enqueueSourceRecovery,
    ).toHaveBeenCalledTimes(1);
    expect(
      notificationService.sendNotificationToMultipleProviders,
    ).not.toHaveBeenCalled();
  });

  it('keeps a failed enqueue owed and skips a lost claim or a capped streak', async () => {
    const { service, dbService, sreAlertTriageQueueService } = createService();
    dbService.getNotificationProviders.mockResolvedValue([]);
    const run = {
      jobId: 'job-1',
      runId: 'r',
      finalStatus: 'failed' as const,
      durationSeconds: 1,
    };
    sreAlertTriageQueueService.enqueueSourceFailure.mockResolvedValueOnce(
      false,
    );
    await service.handleJobNotifications(run);
    expect(dbService.clearPendingJobAlert).not.toHaveBeenCalled();
    expect(dbService.releaseJobIncident).toHaveBeenCalledWith(
      run.jobId,
      run.runId,
    );
    dbService.claimJobIncident.mockResolvedValueOnce(false);
    await service.handleJobNotifications(run);
    dbService.getJobAlertStreakState.mockResolvedValue({
      sent: 3,
      lastSentAt: new Date(),
    });
    await service.handleJobNotifications(run);
    expect(dbService.claimJobIncident).toHaveBeenCalledTimes(2);
    expect(
      sreAlertTriageQueueService.enqueueSourceFailure,
    ).toHaveBeenCalledTimes(1);
  });

  it('logs a release failure without masking the enqueue error', async () => {
    const { service, dbService, sreAlertTriageQueueService } = createService();
    dbService.getNotificationProviders.mockResolvedValue([]);
    sreAlertTriageQueueService.enqueueSourceFailure.mockRejectedValueOnce(
      new Error('queue down'),
    );
    dbService.releaseJobIncident.mockRejectedValueOnce(
      new Error('release failed'),
    );
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    try {
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'r',
        finalStatus: 'failed',
        durationSeconds: 1,
      });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('release failed'),
      );
      expect(log).toHaveBeenLastCalledWith(
        expect.stringContaining('queue down'),
      );
      expect(dbService.clearPendingJobAlert).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('leaves the alert to recovery when that closed the run as stalled', async () => {
    const closed = jest
      .spyOn(runCallback, 'closedAsStalled')
      .mockResolvedValue(true);
    try {
      const { service, dbService, notificationService } = createService();
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-1',
        finalStatus: 'passed',
        durationSeconds: 1,
      });
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
      expect(dbService.clearPendingJobAlert).not.toHaveBeenCalled();
    } finally {
      closed.mockRestore();
    }
  });

  // [failure alerts, timeout alerts, selected channels, incident of a failed run, incident of a timed-out run]
  // The alert settings show who is paged by this table: app/src/components/alerts/alert-settings.spec.tsx.
  const JOB_INCIDENT_CONTRACT: Array<
    [
      boolean,
      boolean,
      'on' | 'off' | 'unreadable',
      string | null,
      string | null,
    ]
  > = [
    [true, true, 'on', 'job_failed', 'job_timeout'],
    [true, false, 'on', 'job_failed', 'job_failed'],
    [false, true, 'on', null, 'job_timeout'],
    [false, false, 'on', null, null],
    // Without a working channel the incident opens all the same.
    [true, true, 'off', 'job_failed', 'job_timeout'],
    [true, true, 'unreadable', null, null],
  ];

  it.each(JOB_INCIDENT_CONTRACT)(
    'opens job incidents as the alert settings say: failures %s, timeouts %s, channel %s',
    async (alertOnFailure, alertOnTimeout, channel, failed, timedOut) => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      for (const [finalStatus, type] of [
        ['failed', failed],
        ['timeout', timedOut],
      ] as const) {
        const {
          service,
          dbService,
          notificationService,
          sreAlertTriageQueueService,
        } = createService();
        Object.assign((await dbService.getJobById()).alertConfig, {
          alertOnFailure,
          alertOnTimeout,
        });
        // The query leaves out channels that are off, and fails when one cannot be decrypted.
        if (channel === 'off')
          dbService.getNotificationProviders.mockResolvedValue([]);
        if (channel === 'unreadable')
          dbService.getNotificationProviders.mockRejectedValue(
            new Error('cannot decrypt'),
          );
        await service.handleJobNotifications({
          jobId: 'job-1',
          runId: 'run-1',
          finalStatus,
          durationSeconds: 1,
        });
        expect(
          notificationService.sendNotificationToMultipleProviders.mock.calls.map(
            ([, payload]) => payload.type,
          ),
        ).toEqual(type && channel === 'on' ? [type] : []);
        // The incident opens from the sent alert, or directly when there is nobody to send it to.
        expect(
          sreAlertTriageQueueService.enqueueAlertHistoryRows,
        ).toHaveBeenCalledTimes(type && channel === 'on' ? 1 : 0);
        expect(
          sreAlertTriageQueueService.enqueueSourceFailure.mock.calls.map(
            ([failure]) => failure.type,
          ),
        ).toEqual(type && channel === 'off' ? [type] : []);
      }
    },
  );

  describe('paging resolve on recovery', () => {
    const passedRun = {
      jobId: 'job-1',
      organizationId: 'org-1',
      projectId: 'project-1',
      runId: 'run-2',
      finalStatus: 'passed' as const,
      durationSeconds: 5,
      results: [{ success: true }],
    };
    const withPaging = (alertOnSuccess: boolean) => {
      const ctx = createService();
      ctx.dbService.getJobById.mockResolvedValue({
        id: 'job-1',
        name: 'Checkout smoke test',
        projectId: 'project-1',
        alertConfig: {
          enabled: true,
          notificationProviders: ['pd', 'slack'],
          failureThreshold: 1,
          recoveryThreshold: 1,
          alertOnFailure: true,
          alertOnSuccess,
          alertOnTimeout: true,
        },
      });
      ctx.dbService.getNotificationProviders.mockResolvedValue([
        { id: 'pd', type: 'webhook', config: { preset: 'pagerduty' } },
        { id: 'slack', type: 'slack', config: {} },
      ]);
      ctx.notificationService.sendNotificationToMultipleProviders.mockResolvedValue(
        { success: 1, failed: 0, results: [] },
      );
      return ctx;
    };
    const sentTo = (ctx: ReturnType<typeof createService>) =>
      ctx.notificationService.sendNotificationToMultipleProviders.mock.calls.map(
        ([providers, payload]: [Array<{ id: string }>, { type: string }]) => ({
          ids: providers.map((provider) => provider.id),
          type: payload.type,
        }),
      );

    it('resolves an open page with success alerts off, and only on the paging channel', async () => {
      const ctx = withPaging(false);
      ctx.dbService.getOpenJobPages.mockResolvedValue(new Set(['pd']));
      await ctx.service.handleJobNotifications(passedRun);
      expect(ctx.dbService.getOpenJobPages).toHaveBeenCalledWith('job-1', [
        'pd',
      ]);
      expect(sentTo(ctx)).toEqual([{ ids: ['pd'], type: 'job_success' }]);
    });

    it.each([
      ['passed', 'Job "Checkout smoke test" has completed successfully.'],
      ['failed', 'Checkout is broken'],
    ] as const)(
      'uses the custom message only for a failure (%s)',
      async (finalStatus, message) => {
        const ctx = withPaging(true);
        const job = await ctx.dbService.getJobById();
        job.alertConfig.customMessage = 'Checkout is broken';
        await ctx.service.handleJobNotifications({ ...passedRun, finalStatus });
        const [, payload] =
          ctx.notificationService.sendNotificationToMultipleProviders.mock
            .calls[0];
        expect(payload.message).toBe(message);
      },
    );

    it.each([
      ['failed', 'https://wiki.example.com/fix'],
      ['passed', undefined],
    ] as const)(
      'sends the runbook link only when the job did not pass (%s)',
      async (finalStatus, expected) => {
        const ctx = withPaging(true);
        const job = await ctx.dbService.getJobById();
        job.alertConfig.runbookUrl = 'https://wiki.example.com/fix';
        await ctx.service.handleJobNotifications({ ...passedRun, finalStatus });
        const [, payload] =
          ctx.notificationService.sendNotificationToMultipleProviders.mock
            .calls[0];
        expect(payload.metadata.runbookUrl).toBe(expected);
      },
    );

    it('sends no resolve to a paging channel without an open page, even with success alerts on', async () => {
      const ctx = withPaging(true);
      await ctx.service.handleJobNotifications(passedRun);
      expect(sentTo(ctx)).toEqual([{ ids: ['slack'], type: 'job_success' }]);
    });

    it('does not resolve when a newer run has failed since (its page is the open one)', async () => {
      const ctx = withPaging(false);
      ctx.dbService.getOpenJobPages.mockResolvedValue(new Set(['pd']));
      ctx.dbService.getRecentRunsForJob.mockResolvedValue([
        {
          id: 'run-3',
          status: 'failed',
          createdAt: new Date('2026-01-01T00:02:00Z'),
        },
        {
          id: 'run-2',
          status: 'passed',
          createdAt: new Date('2026-01-01T00:01:00Z'),
        },
      ]);
      await ctx.service.handleJobNotifications(passedRun);
      expect(
        ctx.notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
    });

    it('does not resolve a page when newer failures pushed the pass out of the run window', async () => {
      const ctx = withPaging(false);
      ctx.dbService.getOpenJobPages.mockResolvedValue(new Set(['pd']));
      ctx.dbService.getRecentRunsForJob.mockResolvedValue(
        Array.from({ length: 30 }, (_, i) => ({
          id: `newer-${i}`,
          status: 'failed',
          createdAt: new Date(Date.UTC(2026, 0, 1, 1, 30 - i)),
        })),
      );
      await ctx.service.handleJobNotifications(passedRun);
      expect(
        ctx.notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
    });

    it('still resolves when the newer runs that pushed the pass out did not fail', async () => {
      const ctx = withPaging(false);
      ctx.dbService.getOpenJobPages.mockResolvedValue(new Set(['pd']));
      ctx.dbService.getRecentRunsForJob.mockResolvedValue(
        Array.from({ length: 30 }, (_, i) => ({
          id: `newer-${i}`,
          status: 'blocked',
          createdAt: new Date(Date.UTC(2026, 0, 1, 1, 30 - i)),
        })),
      );
      await ctx.service.handleJobNotifications(passedRun);
      expect(sentTo(ctx)).toEqual([{ ids: ['pd'], type: 'job_success' }]);
    });

    it('sends nothing on a passing run with success alerts off and no open page', async () => {
      const ctx = withPaging(false);
      await ctx.service.handleJobNotifications(passedRun);
      expect(
        ctx.notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
    });
  });

  it('enqueues created alert-history rows after job notifications', async () => {
    const { service, dbService, sreAlertTriageQueueService } = createService();

    await service.handleJobNotifications({
      jobId: 'job-1',
      organizationId: 'org-1',
      projectId: 'project-1',
      runId: 'run-1',
      finalStatus: 'failed',
      durationSeconds: 42,
      results: [{ success: false }],
    });

    expect(dbService.saveAlertHistory).not.toHaveBeenCalled();
    expect(dbService.finishJobAlert).toHaveBeenCalledTimes(2);
    expect(dbService.finishJobAlert).toHaveBeenLastCalledWith(
      'row-provider-2',
      'failed',
      'failed',
      expect.objectContaining({
        version: 1,
        provider: { id: 'provider-2', type: 'webhook' },
      }),
    );
    expect(
      sreAlertTriageQueueService.enqueueAlertHistoryRows,
    ).toHaveBeenCalledWith([
      { id: 'row-provider-1', status: 'sent' },
      { id: 'row-provider-2', status: 'failed' },
    ]);
  });
  it.each(['failed', 'passed'] as const)(
    'sends nothing for a job that is missing or being deleted (%s run)',
    async (finalStatus) => {
      for (const job of [
        null,
        { id: 'job-1', name: 'x', deletingAt: new Date() },
      ]) {
        const {
          service,
          dbService,
          notificationService,
          sreAlertTriageQueueService,
        } = createService();
        dbService.getJobById.mockResolvedValue(job);
        await service.handleJobNotifications({
          jobId: 'job-1',
          organizationId: 'org-1',
          projectId: 'project-1',
          runId: 'run-1',
          finalStatus,
          durationSeconds: 1,
          results: [{ success: finalStatus === 'passed' }],
        });
        expect(
          notificationService.sendNotificationToMultipleProviders,
        ).not.toHaveBeenCalled();
        expect(dbService.claimJobAlertSlots).not.toHaveBeenCalled();
        expect(
          sreAlertTriageQueueService.enqueueSourceRecovery,
        ).not.toHaveBeenCalled();
      }
    },
  );
  it.each(['failed', 'passed', 'error'] as const)(
    'counts the current %s run once at the threshold boundary',
    async (status) => {
      const { service, dbService, notificationService } = createService();
      const job = await dbService.getJobById();
      job.alertConfig.failureThreshold = 2;
      job.alertConfig.recoveryThreshold = 2;
      dbService.getRecentRunsForJob.mockResolvedValue([
        { id: 'run-1', status },
        { id: 'previous', status: status === 'passed' ? 'failed' : 'passed' },
      ]);
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-1',
        finalStatus: status,
        durationSeconds: 1,
      });
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();

      dbService.getRecentRunsForJob.mockResolvedValue([
        { id: 'run-1', status },
        { id: 'previous', status },
      ]);
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-1',
        finalStatus: status,
        durationSeconds: 1,
      });
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({
          metadata: expect.objectContaining(
            status === 'passed'
              ? { consecutiveSuccesses: 2 }
              : { consecutiveFailures: 2 },
          ),
        }),
      );
    },
  );

  describe('timeout and error paths', () => {
    const params = {
      jobId: 'job-1',
      runId: 'run-1',
      finalStatus: 'timeout',
      durationSeconds: 90,
    } as never;
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
      errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    });
    afterEach(() => errorSpy.mockRestore());

    it('sends a job_timeout warning payload and records it as job_timeout history', async () => {
      const { service, dbService, notificationService } = createService();
      await service.handleJobNotifications(params);

      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({
          type: 'job_timeout',
          severity: 'warning',
          title: 'Job Timeout - Checkout smoke test',
          message: expect.stringContaining('timed out after 90 seconds'),
          targetId: 'job-1',
          metadata: expect.objectContaining({
            runId: 'run-1',
            duration: 90,
            status: 'timeout',
          }),
        }),
      );
      expect(dbService.claimJobAlertSlots).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'job-1',
          runId: 'run-1',
          type: 'job_timeout',
          providerIds: ['provider-1', 'provider-2'],
        }),
      );
      expect(dbService.finishJobAlert).toHaveBeenCalledTimes(2);
    });

    it.each([
      // [SELF_HOSTED, raw error, error sent]
      [
        undefined,
        'connect ECONNREFUSED 10.43.0.1:443',
        CLOUD_JOB_FAILURE_REASON,
      ],
      [
        undefined,
        'Interrupted by worker restart',
        'Interrupted by worker restart',
      ],
      [undefined, REPORT_UNREADABLE_ERROR, REPORT_UNREADABLE_ERROR],
      [undefined, SUMMARY_UNREADABLE_ERROR, SUMMARY_UNREADABLE_ERROR],
      [
        undefined,
        'Execution timed out after 300000ms',
        'Execution timed out after 300000ms',
      ],
      [
        undefined,
        "Failed to securely resolve project variables: variable 'API_KEY' could not be resolved",
        "Failed to securely resolve project variables: variable 'API_KEY' could not be resolved",
      ],
      [
        undefined,
        'Failed to securely resolve project variables: connect ECONNREFUSED 10.43.0.1:5432',
        CLOUD_JOB_FAILURE_REASON,
      ],
      [
        'true',
        'connect ECONNREFUSED 10.43.0.1:443',
        'connect ECONNREFUSED 10.43.0.1:443',
      ],
    ])('with SELF_HOSTED=%s sends %s as %s', async (selfHosted, raw, sent) => {
      const previous = process.env.SELF_HOSTED;
      if (selfHosted === undefined) delete process.env.SELF_HOSTED;
      else process.env.SELF_HOSTED = selfHosted;
      try {
        const { service, notificationService } = createService();
        await service.handleJobNotifications({
          ...(params as object),
          errorMessage: raw,
        } as never);
        expect(
          notificationService.sendNotificationToMultipleProviders,
        ).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            metadata: expect.objectContaining({ errorMessage: sent }),
          }),
        );
      } finally {
        if (previous === undefined) delete process.env.SELF_HOSTED;
        else process.env.SELF_HOSTED = previous;
      }
    });

    it('keeps the test failure of a run that has a report on Cloud', async () => {
      const previous = process.env.SELF_HOSTED;
      delete process.env.SELF_HOSTED;
      try {
        const { service, notificationService } = createService();
        const errorMessage = '1 failed. First failure: Checkout: expected 200';
        await service.handleJobNotifications({
          ...(params as object),
          errorMessage,
          hasReport: true,
        } as never);
        expect(
          notificationService.sendNotificationToMultipleProviders,
        ).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            metadata: expect.objectContaining({ errorMessage }),
          }),
        );
      } finally {
        if (previous !== undefined) process.env.SELF_HOSTED = previous;
      }
    });

    // [prior failed runs, alerts sent, failure after which the last one went out, notifies]
    it.each([
      [0, 0, undefined, false],
      [1, 0, undefined, false],
      [2, 0, undefined, true], // third consecutive failed/timed-out run reaches threshold 3
      [3, 1, 3, false],
      [8, 1, 3, true], // reminder at threshold + 6
      [14, 2, 9, true], // second reminder
      [20, 3, 15, false], // capped at 3 alerts sent
    ])(
      'applies the failure threshold, cadence and cap to timeouts (%i prior failed runs, %i sent -> %s)',
      async (priorFailed, sent, sentAtFailure, notifies) => {
        const { service, dbService, notificationService } = createService();
        (await dbService.getJobById()).alertConfig.failureThreshold = 3;
        dbService.getJobAlertStreakState.mockResolvedValue({
          sent,
          lastSentAt:
            sentAtFailure === undefined
              ? null
              : new Date((sentAtFailure + 0.5) * 1000),
        });
        dbService.getRecentRunsForJob.mockResolvedValue(
          Array.from({ length: priorFailed }, (_, i) => ({
            id: `old-${i}`,
            status: i % 2 ? 'error' : 'failed',
            createdAt: new Date((priorFailed - i) * 1000),
          })),
        );
        await service.handleJobNotifications(params);
        const calls =
          notificationService.sendNotificationToMultipleProviders.mock.calls;
        expect(calls).toHaveLength(notifies ? 1 : 0);
        if (notifies) expect(calls[0][1].type).toBe('job_timeout');
      },
    );

    it('treats a timeout as an ordinary failure when alertOnTimeout is off', async () => {
      const { service, dbService, notificationService } = createService();
      (await dbService.getJobById()).alertConfig.alertOnTimeout = false;
      await service.handleJobNotifications(params);
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ type: 'job_failed' }),
      );
    });

    it('does not notify on timeout when both alertOnTimeout and alertOnFailure are off', async () => {
      const { service, dbService, notificationService } = createService();
      const { alertConfig } = await dbService.getJobById();
      alertConfig.alertOnTimeout = false;
      alertConfig.alertOnFailure = false;
      await service.handleJobNotifications(params);
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
    });

    it('logs and swallows an alert-history save failure', async () => {
      const { service, dbService, sreAlertTriageQueueService } =
        createService();
      dbService.finishJobAlert
        .mockReset()
        .mockRejectedValue(new Error('db down'));
      await expect(
        service.handleJobNotifications(params),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Failed to save alert history row for job job-1: db down',
        ),
      );
      expect(
        sreAlertTriageQueueService.enqueueAlertHistoryRows,
      ).toHaveBeenCalledWith([]);
    });

    it('sends unreserved and records afterwards when the slot cannot be reserved', async () => {
      const { service, dbService, notificationService } = createService();
      dbService.claimJobAlertSlots.mockRejectedValue(new Error('db down'));
      dbService.saveAlertHistory
        .mockReset()
        .mockRejectedValue(new Error('db down'));
      await service.handleJobNotifications(params);
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).toHaveBeenCalledTimes(1);
      expect(dbService.finishJobAlert).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to reserve alert slot'),
      );
      expect(dbService.saveAlertHistory).toHaveBeenCalled();
    });

    it('sends nothing when every provider slot was already claimed for the run', async () => {
      const { service, dbService, notificationService } = createService();
      dbService.claimJobAlertSlots.mockResolvedValue(new Map());
      await service.handleJobNotifications(params);
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
      expect(dbService.finishJobAlert).not.toHaveBeenCalled();
    });

    it('sends only to the providers it claimed and marks a failed send as failed', async () => {
      const { service, dbService, notificationService } = createService();
      dbService.claimJobAlertSlots.mockResolvedValue(
        new Map([['provider-2', 'row-2']]),
      );
      notificationService.sendNotificationToMultipleProviders.mockResolvedValue(
        {
          success: 0,
          failed: 1,
          results: [
            { provider: { id: 'provider-2' }, success: false, error: 'boom' },
          ],
        },
      );
      await service.handleJobNotifications(params);
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).toHaveBeenCalledWith(
        [expect.objectContaining({ id: 'provider-2' })],
        expect.anything(),
      );
      expect(dbService.finishJobAlert).toHaveBeenCalledWith(
        'row-2',
        'failed',
        'boom',
        undefined,
      );
    });

    it('retries a failed alert-history insert so the sent row is stored', async () => {
      const { service, dbService, sreAlertTriageQueueService } =
        createService();
      dbService.claimJobAlertSlots.mockRejectedValue(new Error('no db'));
      const savedRow = { id: 'row-2' };
      dbService.saveAlertHistory
        .mockReset()
        .mockRejectedValueOnce(new Error('db blip'))
        .mockResolvedValue(savedRow);
      await service.handleJobNotifications(params);
      // The first row is retried once, then the second row is saved.
      expect(dbService.saveAlertHistory).toHaveBeenCalledTimes(3);
      // The retry reuses the row id, so a committed-but-unacknowledged insert is not duplicated.
      const ids = dbService.saveAlertHistory.mock.calls.map((call) => call[8]);
      expect(ids[0]).toEqual(expect.any(String));
      expect(ids[1]).toBe(ids[0]);
      expect(ids[2]).not.toBe(ids[0]);
      expect(
        sreAlertTriageQueueService.enqueueAlertHistoryRows,
      ).toHaveBeenCalledWith([savedRow, savedRow]);
    });

    it('counts a run created before the last alert but completed after it toward the reminder', async () => {
      const { service, dbService, notificationService } = createService();
      // Threshold 1: alert after failure 1, reminder 5 failures later (4 more runs plus the current one).
      (await dbService.getJobById()).alertConfig.failureThreshold = 1;
      dbService.getJobAlertStreakState.mockResolvedValue({
        sent: 1,
        lastSentAt: new Date(100_000),
      });
      dbService.getRecentRunsForJob.mockResolvedValue(
        Array.from({ length: 4 }, (_, i) => ({
          id: `old-${i}`,
          status: 'failed',
          createdAt: new Date(50_000 - i), // all created before the alert...
          completedAt: new Date(150_000 + i), // ...and all finished after it
        })),
      );
      await service.handleJobNotifications(params);
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).toHaveBeenCalledTimes(1);
    });

    it('does not count the current run toward a reminder when a newer run already alerted', async () => {
      const { service, dbService, notificationService } = createService();
      (await dbService.getJobById()).alertConfig.failureThreshold = 1;
      dbService.getJobAlertStreakState.mockResolvedValue({
        sent: 1,
        lastSentAt: new Date(200_000),
      });
      // Four failures after the alert plus this run would make five, but this run finished before the alert.
      dbService.getRecentRunsForJob.mockResolvedValue([
        {
          id: 'run-1',
          status: 'failed',
          createdAt: new Date(100_000),
          completedAt: new Date(150_000),
        },
        ...Array.from({ length: 4 }, (_, i) => ({
          id: `new-${i}`,
          status: 'failed',
          createdAt: new Date(210_000 + i),
          completedAt: new Date(220_000 + i),
        })),
      ]);
      await service.handleJobNotifications(params);
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
    });

    it('logs and swallows a failure loading the job', async () => {
      const { service, dbService } = createService();
      dbService.getJobById.mockRejectedValue(new Error('lookup failed'));
      await expect(
        service.handleJobNotifications(params),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Failed to handle job notifications for job job-1: lookup failed',
        ),
      );
    });
  });

  describe('failure alert cap', () => {
    it('alerts at threshold, then every max(5, 2x threshold) failures after the last alert, max 3 sent', () => {
      // Walk a streak the way the service does: record each alert as sent.
      const alertingAt = (t: number, upTo = 40) => {
        let sent = 0;
        let sinceLast = 0;
        const at: number[] = [];
        for (let n = 1; n <= upTo; n++) {
          sinceLast++;
          if (isFailureAlertStreak(n, t, sent, sinceLast)) {
            at.push(n);
            sent++;
            sinceLast = 0;
          }
        }
        return at;
      };
      expect(alertingAt(1)).toEqual([1, 6, 11]);
      expect(alertingAt(2)).toEqual([2, 7, 12]);
      expect(alertingAt(3)).toEqual([3, 9, 15]);
      expect(maxFailureAlertStreak(1)).toBe(11);
      expect(maxFailureAlertStreak(3)).toBe(15);
    });

    // Feeds exactly the rows the service asks for, like the real query would. Run k (oldest = 1) was
    // created at k seconds; `sentAtFailure` is the failure after which the last alert went out.
    it.each([
      [3, 1, 1, false],
      [6, 1, 1, true],
      [11, 2, 6, true],
      [12, 3, 11, false],
      [40, 3, 11, false],
      // Failure alerts were off: no alert was ever sent, so a timeout deep in the streak still alerts.
      [40, 0, undefined, true],
      // Alerts failed to deliver (not counted as sent): the next failure past the threshold retries.
      [7, 0, undefined, true],
    ])(
      'job failure streak of %i with %i alerts sent (last after failure %s) sends=%s',
      async (streak, sent, sentAtFailure, sends) => {
        const { service, dbService, notificationService } = createService();
        dbService.getJobAlertStreakState.mockResolvedValue({
          sent,
          lastSentAt:
            sentAtFailure === undefined
              ? null
              : new Date((sentAtFailure + 0.5) * 1000),
        });
        dbService.getRecentRunsForJob.mockImplementation(
          (_id: string, limit: number) =>
            Promise.resolve(
              Array.from({ length: Math.min(limit, streak) }, (_, i) => ({
                id: i === 0 ? 'run-1' : `old-${i}`,
                status: 'failed',
                createdAt: new Date((streak - i) * 1000),
              })),
            ),
        );
        await service.handleJobNotifications({
          jobId: 'job-1',
          runId: 'run-1',
          finalStatus: 'failed',
          durationSeconds: 1,
        });
        expect(
          notificationService.sendNotificationToMultipleProviders,
        ).toHaveBeenCalledTimes(sends ? 1 : 0);
      },
    );

    it.each([
      [4, false],
      [6, true],
      [11, true],
      [16, false],
      [7, false],
    ])(
      'falls back to the positional rule when alert history is unreadable (streak %i sends=%s)',
      async (streak, sends) => {
        const { service, dbService, notificationService } = createService();
        dbService.getJobAlertStreakState.mockResolvedValue({
          sent: 0,
          lastSentAt: null,
          unknown: true,
        });
        dbService.getRecentRunsForJob.mockImplementation(
          (_id: string, limit: number) =>
            Promise.resolve(
              Array.from({ length: Math.min(limit, streak) }, (_, i) => ({
                id: i === 0 ? 'run-1' : `old-${i}`,
                status: 'failed',
                createdAt: new Date((streak - i) * 1000),
              })),
            ),
        );
        await service.handleJobNotifications({
          jobId: 'job-1',
          runId: 'run-1',
          finalStatus: 'failed',
          durationSeconds: 1,
        });
        expect(
          notificationService.sendNotificationToMultipleProviders,
        ).toHaveBeenCalledTimes(sends ? 1 : 0);
      },
    );

    it('still alerts on a timeout deep in a streak when failure alerts are off', async () => {
      const { service, dbService, notificationService } = createService();
      dbService.getJobById.mockResolvedValue({
        id: 'job-1',
        name: 'J',
        projectId: 'project-1',
        alertConfig: {
          enabled: true,
          notificationProviders: ['provider-1'],
          failureThreshold: 1,
          recoveryThreshold: 1,
          alertOnFailure: false,
          alertOnSuccess: false,
          alertOnTimeout: true,
        },
      });
      dbService.getRecentRunsForJob.mockResolvedValue(
        Array.from({ length: 11 }, (_, i) => ({
          id: `old-${i}`,
          status: 'failed',
          createdAt: new Date((20 - i) * 1000),
        })),
      );
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-1',
        finalStatus: 'timeout',
        durationSeconds: 1,
      });
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).toHaveBeenCalledTimes(1);
    });

    it("dates the recovery signal and the failure claim by the run's finish time", async () => {
      const { service, dbService, sreAlertTriageQueueService } =
        createService();
      const finishedAt = new Date('2026-01-01T00:05:00Z');
      dbService.getRecentRunsForJob.mockResolvedValue([
        { id: 'run-1', status: 'passed', completedAt: finishedAt },
        { id: 'previous', status: 'failed' },
      ]);
      await service.handleJobNotifications({
        jobId: 'job-1',
        projectId: 'project-1',
        runId: 'run-1',
        finalStatus: 'passed',
        durationSeconds: 1,
      });
      expect(
        sreAlertTriageQueueService.enqueueSourceRecovery,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ recoveredAt: finishedAt.toISOString() }),
      );

      dbService.getRecentRunsForJob.mockResolvedValue([
        { id: 'run-2', status: 'failed', completedAt: finishedAt },
      ]);
      await service.handleJobNotifications({
        jobId: 'job-1',
        projectId: 'project-1',
        runId: 'run-2',
        finalStatus: 'failed',
        durationSeconds: 1,
      });
      expect(dbService.claimJobAlertSlots).toHaveBeenCalledWith(
        expect.objectContaining({ observedAt: finishedAt }),
      );
    });

    it('signals a recovery once, right after a failed run, even with alerts off', async () => {
      const { service, dbService, sreAlertTriageQueueService } =
        createService();
      dbService.getJobById.mockResolvedValue({
        id: 'job-1',
        name: 'J',
        alertConfig: { enabled: false, recoveryThreshold: 2 },
      });
      const passAfter = async (history: string[]) => {
        dbService.getRecentRunsForJob.mockResolvedValueOnce(
          history.map((status, i) => ({ id: `r${i}`, status })),
        );
        await service.handleJobNotifications({
          jobId: 'job-1',
          runId: 'run-new',
          finalStatus: 'passed',
          durationSeconds: 1,
        });
      };
      await passAfter(['failed']); // 1 pass, threshold 2: not yet
      await passAfter(['passed', 'failed']); // 2 passes after a failure: recovered
      await passAfter(['passed', 'passed']); // already recovered earlier
      expect(
        sreAlertTriageQueueService.enqueueSourceRecovery,
      ).toHaveBeenCalledTimes(1);
      expect(
        sreAlertTriageQueueService.enqueueSourceRecovery,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ sourceType: 'job', sourceId: 'job-1' }),
      );
    });

    it('an older run passing after a newer one failed neither recovers nor sends a success alert', async () => {
      const {
        service,
        dbService,
        sreAlertTriageQueueService,
        notificationService,
      } = createService();
      dbService.getJobById.mockResolvedValue({
        id: 'job-1',
        name: 'J',
        alertConfig: {
          enabled: true,
          alertOnSuccess: true,
          recoveryThreshold: 1,
          failureThreshold: 1,
          notificationProviders: ['p1'],
        },
      });
      dbService.getNotificationProviders.mockResolvedValue([
        { id: 'p1', type: 'email', config: {} },
      ]);
      dbService.getRecentRunsForJob.mockResolvedValue([
        {
          id: 'run-b',
          status: 'failed',
          createdAt: new Date('2026-12-15T10:02:00Z'),
        },
        {
          id: 'run-a',
          status: 'passed',
          createdAt: new Date('2026-12-15T10:00:00Z'),
        },
      ]);
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-a',
        finalStatus: 'passed',
        durationSeconds: 1,
      });
      expect(
        sreAlertTriageQueueService.enqueueSourceRecovery,
      ).not.toHaveBeenCalled();
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
    });

    it('a passed run pushed out of the recent window by newer failures signals no recovery', async () => {
      const { service, dbService, sreAlertTriageQueueService } =
        createService();
      dbService.getJobById.mockResolvedValue({
        id: 'job-1',
        name: 'J',
        alertConfig: { enabled: false, recoveryThreshold: 1 },
      });
      dbService.getRecentRunsForJob.mockResolvedValueOnce([
        {
          id: 'run-c',
          status: 'failed',
          createdAt: new Date('2026-12-15T10:03:00Z'),
        },
        {
          id: 'run-b',
          status: 'failed',
          createdAt: new Date('2026-12-15T10:02:00Z'),
        },
      ]);
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-a',
        finalStatus: 'passed',
        durationSeconds: 1,
      });
      expect(
        sreAlertTriageQueueService.enqueueSourceRecovery,
      ).not.toHaveBeenCalled();
    });

    it('logs and carries on when the recovery signal could not be queued', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation();
      const { service, dbService, sreAlertTriageQueueService } =
        createService();
      sreAlertTriageQueueService.enqueueSourceRecovery.mockResolvedValue(false);
      dbService.getJobById.mockResolvedValue({
        id: 'job-1',
        name: 'J',
        alertConfig: { enabled: false, recoveryThreshold: 1 },
      });
      dbService.getRecentRunsForJob.mockResolvedValueOnce([
        { id: 'r0', status: 'failed' },
      ]);
      await expect(
        service.handleJobNotifications({
          jobId: 'job-1',
          runId: 'run-new',
          finalStatus: 'passed',
          durationSeconds: 1,
        }),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Recovery signal for job job-1'),
      );
      errorSpy.mockRestore();
    });

    it('does not alert for a run the user cancelled', async () => {
      const { service, notificationService } = createService();
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-1',
        finalStatus: 'error',
        cancelled: true,
        durationSeconds: 1,
      });
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).not.toHaveBeenCalled();
    });

    it('skips cancelled runs when counting the failure streak', async () => {
      const { service, dbService, notificationService } = createService();
      dbService.getJobById.mockResolvedValue({
        id: 'job-1',
        name: 'J',
        projectId: 'project-1',
        alertConfig: {
          enabled: true,
          notificationProviders: ['provider-1'],
          failureThreshold: 2,
          recoveryThreshold: 1,
          alertOnFailure: true,
          alertOnSuccess: false,
          alertOnTimeout: false,
        },
      });
      dbService.getRecentRunsForJob.mockResolvedValue([
        { id: 'r1', status: 'error', errorDetails: RUN_CANCELLATION_MARKER },
        { id: 'r0', status: 'failed', errorDetails: null },
      ]);
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-new',
        finalStatus: 'failed',
        durationSeconds: 1,
      });
      // current + r0 = 2 consecutive failures (threshold 2); the cancelled r1 must not count.
      expect(
        notificationService.sendNotificationToMultipleProviders,
      ).toHaveBeenCalledTimes(1);
    });

    it('requests enough history to see the last capped alert', async () => {
      const { service, dbService } = createService();
      await service.handleJobNotifications({
        jobId: 'job-1',
        runId: 'run-1',
        finalStatus: 'failed',
        durationSeconds: 1,
      });
      expect(dbService.getRecentRunsForJob).toHaveBeenCalledWith(
        'job-1',
        12,
        undefined,
        false,
      );
    });
  });
});
