/**
 * Real-PostgreSQL test for the test a synthetic monitor may run. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is
 * set (CI sets it).
 */
import { eq } from 'drizzle-orm';
import {
  createTestDatabase,
  seedMonitor,
} from '../monitor-control/pg-test-database';
import { DbService } from './db.service';
import * as schema from './schema';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('the test of a synthetic monitor (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await testDb?.drop();
  });

  it('is found only in the project of the monitor', async () => {
    const { db } = testDb;
    const { monitorId, organizationId } = await seedMonitor(db, testDb.client);
    const [own] = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.organizationId, organizationId));
    const [otherOrganization] = await db
      .insert(schema.organization)
      .values({ name: 'Other', createdAt: new Date() })
      .returning();
    const [sibling, foreign] = await db
      .insert(schema.projects)
      .values([
        { organizationId, name: 'Sibling' },
        { organizationId: otherOrganization.id, name: 'Foreign' },
      ])
      .returning();
    const tests = await db
      .insert(schema.tests)
      .values(
        [own, sibling, foreign].map((project) => ({
          title: project.name,
          script: 'c2NyaXB0',
          organizationId: project.organizationId,
          projectId: project.id,
        })),
      )
      .returning();
    const service = new DbService(db);

    const found = await Promise.all(
      tests.map((test) => service.getTestById(test.id, monitorId)),
    );

    expect(found.map((test) => test?.title)).toEqual([
      'Project',
      undefined,
      undefined,
    ]);
    expect(found[0]).toMatchObject({ id: tests[0].id, projectId: own.id });

    // A monitor being deleted runs nothing.
    await db
      .update(schema.monitors)
      .set({ deletingAt: new Date() })
      .where(eq(schema.monitors.id, monitorId));
    expect(await service.getTestById(tests[0].id, monitorId)).toBeFalsy();
  });
});
