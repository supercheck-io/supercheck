/**
 * An outage from the evaluator to the receiver: real PostgreSQL, real encryption, a real HTTP request and a real
 * SMTP conversation. monitor-alert-claims.pg.spec.ts covers the claim races with a fake channel layer. Skipped
 * unless MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it).
 */
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server,
} from 'node:net';
import { Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import type { DbService } from '../db/db.service';
import { encryptNotificationProviderConfig } from '../common/notification-provider-crypto';
import { EmailTemplateService } from '../email-template/email-template.service';
import {
  createTestDatabase,
  seedMonitor,
} from '../monitor-control/pg-test-database';
import { NotificationService } from '../notification/notification.service';
import {
  MonitorEvaluator,
  type AggregatedAlertState,
} from './monitor-evaluator';
import { MonitorAlertService } from './services/monitor-alert.service';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const TOKEN = 'Bearer local-receiver-token';
const RECIPIENT = 'on-call@mail.supercheck-test.dev';

suite('alert delivery (PostgreSQL, HTTP, SMTP)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let notifications: NotificationService;
  let monitorId: string;
  let state: AggregatedAlertState;
  const previousEnv = { ...process.env };

  // The receiver answers with the next status in `replies`, then 200.
  const requests: Array<{ authorization?: string; body: string }> = [];
  let replies: number[] = [];
  const receiver = createHttpServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      requests.push({ authorization: request.headers.authorization, body });
      // Echoes the address and credential, as a receiver's error page can.
      response
        .writeHead(replies.shift() ?? 200)
        .end(`${request.url} ${request.headers.authorization}`);
    });
  });

  // Just enough SMTP to accept a message.
  const mails: Array<{ to: string; data: string }> = [];
  const mailServer = createTcpServer((socket) => {
    let to = '';
    let data: string | null = null;
    let buffer = '';
    socket.on('error', () => undefined);
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      for (let end; (end = buffer.indexOf('\r\n')) >= 0;) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== null) {
          if (line === '.') {
            mails.push({ to, data });
            data = null;
            socket.write('250 ok\r\n');
          } else data += `${line}\n`;
        } else if (/^DATA/i.test(line)) {
          data = '';
          socket.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else {
          if (/^RCPT/i.test(line)) to = /<(.+)>/.exec(line)?.[1] ?? '';
          socket.write('250 ok\r\n');
        }
      }
    });
  });

  const listen = (server: Server) =>
    new Promise<number>((resolve) =>
      server.listen(0, '127.0.0.1', () =>
        resolve((server.address() as AddressInfo).port),
      ),
    );

  beforeAll(async () => {
    const [webhookPort, smtpPort] = await Promise.all([
      listen(receiver),
      listen(mailServer),
    ]);
    Object.assign(process.env, {
      SECRET_ENCRYPTION_KEY: 'a'.repeat(64),
      SELF_HOSTED: 'true',
      ALLOW_INTERNAL_TARGETS: 'true',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtpPort),
      SMTP_SECURE: 'false',
      SMTP_FROM_EMAIL: 'alerts@mail.supercheck-test.dev',
      APP_URL: 'https://app.example.com',
      RECEIVER_URL: `http://127.0.0.1:${webhookPort}/hooks/secret-path`,
    });
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASSWORD;
    testDb = await createTestDatabase(url!);
    notifications = new NotificationService(new EmailTemplateService());
  });

  afterAll(async () => {
    notifications?.onApplicationShutdown();
    receiver.closeAllConnections();
    receiver.close();
    mailServer.close();
    await testDb?.drop();
    process.env = previousEnv;
  });

  beforeEach(async () => {
    for (const level of ['log', 'warn', 'error'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    requests.length = 0;
    mails.length = 0;
    replies = [];
    let organizationId: string;
    ({ monitorId, organizationId } = await seedMonitor(
      testDb.db,
      testDb.client,
    ));
    const [project] = await testDb.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.organizationId, organizationId));
    const channels = await testDb.db
      .insert(schema.notificationProviders)
      .values(
        [
          {
            name: 'Receiver',
            type: 'webhook' as const,
            config: {
              url: process.env.RECEIVER_URL,
              headers: { Authorization: TOKEN },
            },
          },
          {
            name: 'On call',
            type: 'email' as const,
            config: { emails: RECIPIENT },
          },
        ].map((channel) => ({
          ...channel,
          organizationId,
          projectId: project.id,
          // As the app stores it: encrypted, bound to the project.
          config: encryptNotificationProviderConfig(
            channel.config as never,
            project.id,
          ) as never,
        })),
      )
      .returning();
    await testDb.db.insert(schema.monitorNotificationSettings).values(
      channels.map((channel) => ({
        monitorId,
        notificationProviderId: channel.id,
      })),
    );
    state = {
      consecutiveFailureCount: 1,
      consecutiveSuccessCount: 0,
      alertsSentForFailure: 0,
      alertsSentForRecovery: 0,
      executionGroupId: 'group-1',
      outageKey: randomUUID(),
    };
  });

  /** One check's verdict, evaluated by its own worker over the shared database. */
  async function check(currentStatus: 'up' | 'down') {
    await testDb.db
      .update(schema.monitors)
      .set({
        status: currentStatus,
        config: {
          locationConfig: { enabled: true, locations: ['a', 'b'] },
          aggregatedAlertState: state,
        } as never,
      })
      .where(eq(schema.monitors.id, monitorId));
    const [monitor] = await testDb.db
      .select()
      .from(schema.monitors)
      .where(eq(schema.monitors.id, monitorId));
    const dbService = { db: testDb.db } as unknown as DbService;
    const triage = {
      enqueueAlertHistoryRows: jest.fn().mockResolvedValue(undefined),
      enqueueSourceRecovery: jest.fn().mockResolvedValue(true),
      enqueueSourceFailure: jest.fn().mockResolvedValue(true),
    };
    const alerts = new MonitorAlertService(
      dbService,
      { get: () => 'https://app.example.com' } as never,
      notifications,
      triage as never,
    );
    return new MonitorEvaluator(dbService, alerts).evaluateAndSendAlert({
      monitorId,
      monitor,
      previousStatus: 'down',
      currentStatus,
      reason: 'HTTP 503 in 2/2 locations',
      metadata: { locationResults: [{}, {}] },
      preparedAlertState: state,
      observedAt: new Date(),
    });
  }

  const history = () =>
    testDb.db
      .select()
      .from(schema.alertHistory)
      .where(eq(schema.alertHistory.monitorId, monitorId));

  it('tells the webhook and the mailbox about an outage once, and once about the recovery', async () => {
    await check('down');
    await check('down'); // the next check, or a second worker

    expect(requests).toHaveLength(1);
    expect(requests[0].authorization).toBe(TOKEN);
    expect(requests[0].body).toContain('HTTP 503 in 2/2 locations');
    expect(mails.map((mail) => mail.to)).toEqual([RECIPIENT]);
    expect(mails[0].data).toMatch(/^Subject: .*API/m);

    state = {
      ...state,
      consecutiveFailureCount: 0,
      consecutiveSuccessCount: 1,
      alertsSentForFailure: 1,
    };
    await check('up');
    await check('up');

    expect(requests).toHaveLength(2);
    expect(requests[1].body).toMatch(/recover/i);
    expect(mails).toHaveLength(2);
    expect(
      (await history()).map((row) => `${row.type}:${row.status}`).sort(),
    ).toEqual([
      'monitor_failure:sent',
      'monitor_failure:sent',
      'monitor_recovery:sent',
      'monitor_recovery:sent',
    ]);
  });

  it('retries a receiver that is briefly unavailable, without a second alert or email', async () => {
    replies = [503];
    await check('down');
    expect(requests).toHaveLength(2);
    expect(mails).toHaveLength(1);
    expect((await history()).map((row) => row.status)).toEqual([
      'sent',
      'sent',
    ]);
  });

  it('records a refused delivery without its address or credentials, and the next check delivers it', async () => {
    replies = [404];
    expect(await check('down')).toMatchObject({ deliveryFailed: true });
    const rows = await history();
    expect(rows.map((row) => row.status).sort()).toEqual(['failed', 'sent']);
    expect(JSON.stringify(rows)).not.toMatch(
      /secret-path|local-receiver-token/,
    );

    await check('down');
    expect(requests).toHaveLength(2);
    expect(mails).toHaveLength(1);
    expect((await history()).map((row) => row.status)).toEqual([
      'sent',
      'sent',
    ]);
  });
});
