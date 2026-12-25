/** What a Playwright job reports about each of its tests. */
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { ConfigService } from '@nestjs/config';
import {
  ExecutionService,
  NO_REPORT_ERROR,
  REPORT_UNREADABLE_ERROR,
} from './execution.service';

const TIME_LIMIT_ERRORS = [
  { message: 'Timed out waiting 300s for the test suite to run' },
  { message: 'Timed out waiting 300s for the teardown for test suite to run' },
];

const spec = (file: string, status: string) => ({
  file,
  specs: [
    {
      title: file,
      file,
      tests: [{ projectName: 'chromium', results: [{ status }] }],
    },
  ],
});

function runJob(
  report: Record<string, unknown> | string | null,
  container: Record<string, unknown>,
  uploadReport = jest
    .fn()
    .mockResolvedValue({ success: true, reportUrl: 'https://s3/r' }),
  mergeRunMetadata = jest.fn().mockResolvedValue(undefined),
) {
  const service = new ExecutionService(
    { get: () => undefined } as unknown as ConfigService,
    {
      getBaseUrlForEntity: () => 'https://s3/run',
      prepareFileVariables: jest
        .fn()
        .mockResolvedValue({ additionalFiles: {}, filePaths: {} }),
    } as never,
    {
      storeReportMetadata: jest.fn().mockResolvedValue(undefined),
      mergeRunMetadata,
    } as never,
    {} as never,
    { uploadReport } as never,
    {
      resolveWorkerDir: jest.fn().mockResolvedValue('/worker'),
      resolveBrowsersPath: jest.fn().mockResolvedValue(null),
      executeInContainer: jest.fn(
        async (_script, _command, options: { extractToHost: string }) => {
          if (report) {
            mkdirSync(options.extractToHost, { recursive: true });
            writeFileSync(
              path.join(options.extractToHost, 'results.json'),
              typeof report === 'string' ? report : JSON.stringify(report),
            );
          }
          return {
            success: false,
            exitCode: 1,
            stdout: 'done',
            stderr: '',
            duration: 1,
            started: true,
            timedOut: false,
            ...container,
          };
        },
      ),
    } as never,
    { isCancelled: jest.fn().mockResolvedValue(false) } as never,
    {} as never,
    {
      resolveProjectVariables: jest
        .fn()
        .mockResolvedValue({ variables: {}, secrets: {}, files: {} }),
    } as never,
    {} as never,
  );
  return service['runJobReserved']({
    jobId: 'job-1',
    runId: 'run-1',
    organizationId: 'org-1',
    projectId: 'project-1',
    testScripts: ['a', 'b'].map((id) => ({
      id,
      script: 'test("x", async () => {});',
    })),
  } as never).finally(() => service.onModuleDestroy());
}

describe('Playwright job results', () => {
  it('reports each test on its own instead of failing them all', async () => {
    const result = await runJob(
      {
        suites: [
          spec('001-a.spec.ts', 'passed'),
          spec('002-b.spec.ts', 'failed'),
        ],
      },
      { stdout: '1 failed' },
    );
    expect(result).toMatchObject({ success: false, timedOut: false });
    expect(result.results.map((r) => r.success)).toEqual([true, false]);
    expect(result.results[0].error).toBeNull();
    expect(result.results[1].error).toContain('1 failed');
  });

  it('marks a run Playwright stopped at its time limit, and the tests it never finished', async () => {
    const result = await runJob(
      {
        errors: TIME_LIMIT_ERRORS,
        suites: [
          spec('001-a.spec.ts', 'passed'),
          spec('002-b.spec.ts', 'skipped'),
        ],
      },
      {},
    );
    expect(result).toMatchObject({
      success: false,
      timedOut: true,
      error: 'Execution timed out after 300000ms',
    });
    expect(result.results.map((r) => r.success)).toEqual([true, false]);
  });

  it('does not count a test as passed when the run ended before it finished', async () => {
    const partly = spec('001-a.spec.ts', 'passed');
    partly.specs.push({
      title: 'never finished',
      file: '001-a.spec.ts',
      tests: [
        {
          projectName: 'chromium',
          status: 'skipped',
          expectedStatus: 'passed',
          results: [],
        },
      ],
    } as never);
    const result = await runJob(
      {
        errors: TIME_LIMIT_ERRORS,
        suites: [partly, spec('002-b.spec.ts', 'passed')],
      },
      {},
    );
    expect(result.results.map((r) => r.success)).toEqual([false, true]);
  });

  it('marks a run the worker stopped before any report was written', async () => {
    const result = await runJob(null, {
      timedOut: true,
      error: 'Execution timed out after 3600000ms',
    });
    expect(result).toMatchObject({
      timedOut: true,
      error: 'Execution timed out after 3600000ms',
    });
    expect(result.results.map((r) => r.success)).toEqual([false, false]);
  });

  it.each([
    ['errors is not a list', { errors: {} }],
    ['a message is not text', { errors: [null, { message: 5 }] }],
  ])('keeps the measured time when %s', async (_name, report) => {
    const result = await runJob(report, { billableMs: 42_000 });
    expect(result).toMatchObject({
      success: false,
      timedOut: false,
      billableMs: 42_000,
    });
  });

  it('still reports a timeout when storing the report fails', async () => {
    const result = await runJob(
      { errors: TIME_LIMIT_ERRORS },
      { billableMs: 300_000 },
      jest.fn().mockRejectedValue(new Error('storage unavailable')),
    );
    expect(result).toMatchObject({
      success: false,
      timedOut: true,
      error: 'Execution timed out after 300000ms',
      billableMs: 300_000,
    });
  });

  it('fails a job when one of its scripts holds no test, and says which', async () => {
    // Playwright exits 0 here and leaves the file out of its report.
    const result = await runJob(
      { suites: [spec('001-a.spec.ts', 'passed')] },
      { success: true, exitCode: 0 },
    );
    expect(result).toMatchObject({
      success: false,
      error: 'No test found in the script of: b',
    });
    expect(result.results).toMatchObject([
      { testId: 'a', success: true, error: null },
      {
        testId: 'b',
        success: false,
        error: 'No test found in the script of: b',
      },
    ]);
  });

  it.each([
    [
      'names the scripts when none of them holds a test',
      ['Error: No tests found'],
      'No test found in the script of: a, b',
    ],
    [
      'keeps the error of a script that does not load',
      ['SyntaxError: b.spec.js', 'Error: No tests found'],
      'Script execution failed. See the report for details.',
    ],
  ])('%s', async (_name, messages, error) => {
    const result = await runJob(
      { suites: [], errors: messages.map((message) => ({ message })) },
      { error: 'Process exited with code 1' },
    );
    expect(result).toMatchObject({ success: false, error });
    expect(result.results.map((r) => r.error)).toEqual([error, error]);
  });

  it.each([
    ['a script holds no test', ['a'], { a: 'passed', b: 'failed' }, ['b']],
    ['the report names no test at all', [], {}, []],
  ])(
    'stores the outcome of each test of the run when %s',
    async (_name, reported, testStatuses, testsNotRun) => {
      const mergeRunMetadata = jest.fn().mockResolvedValue(undefined);
      await runJob(
        { suites: reported.map((id) => spec(`001-${id}.spec.ts`, 'passed')) },
        { success: true, exitCode: 0 },
        undefined,
        mergeRunMetadata,
      );
      expect(mergeRunMetadata).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ testStatuses, testsNotRun }),
      );
    },
  );

  it('says why a run failed that ended without a report', async () => {
    // A script that calls process.exit(0): Playwright exits 0 and writes nothing.
    const result = await runJob(null, { success: true, exitCode: 0 });
    expect(result).toMatchObject({ success: false, error: NO_REPORT_ERROR });
    expect(result.results.map((r) => r.error)).toEqual([
      NO_REPORT_ERROR,
      NO_REPORT_ERROR,
    ]);
  });

  it('says that a report is there but cannot be read', async () => {
    const result = await runJob('{"status":"passed"', {
      success: true,
      exitCode: 0,
    });
    expect(result).toMatchObject({
      success: false,
      error: REPORT_UNREADABLE_ERROR,
    });
  });

  it.each([
    ['12 failed', `12 failed. ${REPORT_UNREADABLE_ERROR}`],
    ['done', REPORT_UNREADABLE_ERROR],
  ])(
    'says that the report cannot be read when tests failed too (output: %s)',
    async (stdout, error) => {
      const result = await runJob('{"status":"failed"', { stdout });
      expect(result).toMatchObject({ success: false, error });
      expect(result.results.map((r) => r.error)).toEqual([error, error]);
    },
  );

  it('keeps the failure of another test as the reason of the run', async () => {
    const result = await runJob(
      { suites: [spec('001-a.spec.ts', 'failed')] },
      { stdout: '1 failed' },
    );
    expect(result.error).toContain('1 failed');
    expect(result.results[0].error).toContain('1 failed');
    expect(result.results[1].error).toBe('No test found in the script of: b');
  });

  it('keeps the result of a run whose report names no test at all', async () => {
    const result = await runJob({ suites: [] }, { success: true, exitCode: 0 });
    expect(result).toMatchObject({ success: true, error: null });
  });

  it.each([
    'Report upload failed',
    'Report not found',
    'Report too large to build',
    'Report secret scrubbing failed',
  ])('keeps the test results when the report is lost: %s', async (error) => {
    const upload = jest.fn().mockResolvedValue({ success: false, error });
    const passed = await runJob(
      {
        suites: [
          spec('001-a.spec.ts', 'passed'),
          spec('002-b.spec.ts', 'passed'),
        ],
      },
      { success: true, exitCode: 0 },
      upload,
    );
    expect(passed).toMatchObject({
      success: true,
      error: null,
      reportUrl: null,
    });
    const failed = await runJob(
      {
        suites: [
          spec('001-a.spec.ts', 'passed'),
          spec('002-b.spec.ts', 'failed'),
        ],
      },
      { stdout: '1 failed' },
      upload,
    );
    expect(failed).toMatchObject({ success: false, reportUrl: null });
    expect(failed.error).toContain('1 failed');
  });
});
