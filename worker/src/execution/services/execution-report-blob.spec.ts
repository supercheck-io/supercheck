/** The container writes a blob report only; the HTML report is built by the worker. */
import type { ConfigService } from '@nestjs/config';
import { ExecutionService } from './execution.service';

function createService() {
  const service = new ExecutionService(
    { get: () => undefined } as unknown as ConfigService,
    {} as never,
    {} as never,
    {} as never,
    { uploadReport: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  Object.assign(service, {
    containerExecutorService: {
      resolveWorkerDir: async () => '/worker',
      resolveBrowsersPath: async () => '/browsers',
    },
  });
  return service;
}

describe('ExecutionService container report output', () => {
  it('asks the container for a blob report, never an HTML report', async () => {
    const service = createService();
    const execute = jest
      .spyOn(service, 'executeCommandSafely' as never)
      .mockResolvedValue({ success: true, stdout: '', stderr: '' } as never);

    await service['executePlaywrightDirectly'](
      { scriptContent: 'test', fileName: 'test.spec.ts' },
      '/tmp/reports',
      false,
    );

    const [, , options] = execute.mock.calls[0] as unknown as [
      string,
      string[],
      {
        env: Record<string, string>;
        ensureDirectories: string[];
        extractFromContainer: string;
      },
    ];
    expect(options.env.PLAYWRIGHT_BLOB_OUTPUT_DIR).toBe(
      '/tmp/playwright-reports/blob',
    );
    expect(options.env).not.toHaveProperty('PLAYWRIGHT_HTML_REPORT');
    expect(options.ensureDirectories.join()).not.toContain('html');
    service.onModuleDestroy();
  });
});
