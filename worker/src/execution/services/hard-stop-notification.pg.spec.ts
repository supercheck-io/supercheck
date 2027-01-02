/**
 * Real-PostgreSQL test for who gets the spending limit email. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is set
 * (CI sets it).
 */
import {
  createTestDatabase,
  seedMonitor,
} from '../../monitor-control/pg-test-database';
import * as schema from '../../db/schema';
import * as smtp from '../../common/utils/smtp-transport';
import { HardStopNotificationService } from './hard-stop-notification.service';

jest.mock('../../common/utils/smtp-transport', () => ({
  sendMailToRecipients: jest.fn(),
  closeSmtpTransport: jest.fn(),
}));
jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('spending limit email recipients (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
  });
  afterAll(async () => {
    await testDb?.drop();
  });

  it('are the owner and admins who are not suspended', async () => {
    const { db } = testDb;
    const { organizationId } = await seedMonitor(db, testDb.client);
    const hour = 3_600_000;
    const people = [
      { email: 'owner@acme.test', role: 'org_owner' as const },
      {
        email: 'suspended@acme.test',
        role: 'org_admin' as const,
        banned: true,
      },
      {
        email: 'suspended-for-now@acme.test',
        role: 'org_admin' as const,
        banned: true,
        banExpires: new Date(Date.now() + hour),
      },
      {
        email: 'back@acme.test',
        role: 'org_admin' as const,
        banned: true,
        banExpires: new Date(Date.now() - hour),
      },
      { email: 'editor@acme.test', role: 'project_editor' as const },
    ];
    for (const { role, ...person } of people) {
      const [user] = await db
        .insert(schema.user)
        .values({ name: person.email, ...person })
        .returning();
      await db.insert(schema.member).values({
        userId: user.id,
        organizationId,
        role,
        createdAt: new Date(),
      });
    }
    const send = jest.mocked(smtp.sendMailToRecipients);
    send.mockResolvedValue({ sentCount: 2, failedRecipients: [], errors: {} });
    const redis = {
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
    };
    const service = new HardStopNotificationService(db, {
      getClient: () => redis,
    } as never);

    await expect(
      service.notify(organizationId, 'run-1', 'limit'),
    ).resolves.toEqual({ sent: true });

    expect([...send.mock.calls[0][0]].sort()).toEqual([
      'back@acme.test',
      'owner@acme.test',
    ]);
  });
});
