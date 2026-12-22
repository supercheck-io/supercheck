/**
 * Real-PostgreSQL test: synthetic monitor checks use their organization's own running capacity, so a busy organization
 * cannot take more than its plan's share, and another organization's test run starts on the same worker without waiting.
 * Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is set.
 */
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import { createTestDatabase } from '../../monitor-control/pg-test-database';
import {
  ExecutionAdmissionService,
  ExecutionCapacityError,
} from './execution-admission.service';
import { ExecutionService } from './execution.service';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const CHECKS = 40;
const code = 'test("a", async () => {});';

suite('synthetic checks and other organizations (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let service: ExecutionService;
  let capacity: number;
  const selfHosted = process.env.SELF_HOSTED;

  beforeAll(async () => {
    delete process.env.SELF_HOSTED;
    testDb = await createTestDatabase(url!);
    const pro = await testDb.db.query.planLimits.findFirst({
      where: eq(schema.planLimits.plan, 'pro'),
    });
    capacity = pro!.runningCapacity;
    service = new ExecutionService(
      { get: (_key: string, fallback?: unknown) => fallback } as never,
      {
        prepareFileVariables: jest
          .fn()
          .mockResolvedValue({ additionalFiles: {}, filePaths: {} }),
        getBaseUrlForEntity: () => 'https://s3/run',
      } as never,
      { storeReportMetadata: jest.fn().mockResolvedValue(undefined) } as never,
      {} as never,
      {} as never,
      {} as never,
      { isCancelled: jest.fn().mockResolvedValue(false) } as never,
      {} as never,
      {} as never,
      new ExecutionAdmissionService(testDb.db),
    );
  });
  afterAll(async () => {
    if (selfHosted === undefined) delete process.env.SELF_HOSTED;
    else process.env.SELF_HOSTED = selfHosted;
    service?.onModuleDestroy();
    if (testDb) await testDb.drop();
  });

  const proOrganization = async (name: string) =>
    (
      await testDb.db
        .insert(schema.organization)
        .values({
          name,
          createdAt: new Date(),
          polarCustomerId: `customer-${name}`,
          subscriptionPlan: 'pro',
          subscriptionStatus: 'active',
        } as never)
        .returning()
    )[0].id;

  it("caps a busy organization at its plan and starts another organization's test run at once", async () => {
    const busy = await proOrganization('busy');
    const other = await proOrganization('other');
    let finishAll!: () => void;
    const finished = new Promise<void>((resolve) => (finishAll = resolve));
    // Every started container stays running until the test ends, the worst case for a waiting run.
    const container = jest
      .spyOn(service, '_executePlaywrightNativeRunner' as never)
      .mockImplementation((async () => {
        await finished;
        return { success: false, interrupted: true, started: true };
      }) as never);

    const refusals: unknown[] = [];
    // The same arguments the monitor service passes for a synthetic check.
    const checks = Array.from({ length: CHECKS }, () =>
      service
        .runSingleTest(
          { testId: 'synthetic', organizationId: busy, code },
          true,
          true,
        )
        .catch((error: unknown) => refusals.push(error)),
    );
    let run: Promise<unknown> | undefined;
    try {
      await waitFor(
        () => container.mock.calls.length + refusals.length === CHECKS,
      );
      expect(container).toHaveBeenCalledTimes(capacity);
      expect(refusals).toHaveLength(CHECKS - capacity);
      expect(
        refusals.every((error) => error instanceof ExecutionCapacityError),
      ).toBe(true);

      let runError: unknown;
      run = service
        .runSingleTest({ testId: 'run', organizationId: other, code })
        .catch((error: unknown) => (runError = error));
      // It starts while all of the busy organization's checks still hold their slots.
      await waitFor(
        () => container.mock.calls.length > capacity || runError !== undefined,
      );
      expect(runError).toBeUndefined();
      expect(container).toHaveBeenCalledTimes(capacity + 1);
    } finally {
      finishAll();
      await Promise.all([...checks, run]);
    }
  });
});

async function waitFor(done: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
