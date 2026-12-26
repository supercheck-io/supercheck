/**
 * Real-PostgreSQL test for which alert channels a run may use. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is set.
 */
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import {
  createTestDatabase,
  seedMonitor,
} from '../../monitor-control/pg-test-database';
import { DbService } from './db.service';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('DbService.getNotificationProviders (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let service: DbService;

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    service = new DbService(testDb.db, {} as never);
  });

  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  it("returns only the project's own enabled channels among the requested ids", async () => {
    const { db } = testDb;
    const { organizationId } = await seedMonitor(db, testDb.client);
    const [project] = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.organizationId, organizationId));
    const [sibling] = await db
      .insert(schema.projects)
      .values({ organizationId, name: 'Sibling' })
      .returning();
    const [otherOrg] = await db
      .insert(schema.organization)
      .values({ name: 'Other', createdAt: new Date() })
      .returning();

    const own = { organizationId, projectId: project.id };
    const channel = (name: string, owner: object) => ({
      ...own,
      name,
      type: 'webhook' as const,
      config: { url: `https://hooks.example.com/${name}` },
      ...owner,
    });
    const rows = await db
      .insert(schema.notificationProviders)
      .values([
        channel('own', {}),
        channel('disabled', { isEnabled: false }),
        channel('sibling-project', { projectId: sibling.id }),
        channel('other-organization', { organizationId: otherOrg.id }),
        channel('not-requested', {}),
      ] as never)
      .returning();
    const requested = rows.filter((row) => row.name !== 'not-requested');

    await expect(
      service.getNotificationProviders(
        requested.map((row) => row.id),
        organizationId,
        project.id,
      ),
    ).resolves.toEqual([
      {
        id: rows.find((row) => row.name === 'own')!.id,
        type: 'webhook',
        config: { url: 'https://hooks.example.com/own' },
      },
    ]);

    const disabled = rows.find((row) => row.name === 'disabled')!;
    const lookup = () =>
      service.getNotificationProviders(
        [disabled.id],
        organizationId,
        project.id,
      );
    await expect(lookup()).resolves.toEqual([]);
    await db
      .delete(schema.notificationProviders)
      .where(eq(schema.notificationProviders.id, disabled.id));
    await expect(lookup()).resolves.toEqual([]);
  });
});
