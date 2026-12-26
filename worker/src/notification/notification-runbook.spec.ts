import type { EmailTemplateService } from '../email-template/email-template.service';
import {
  NotificationService,
  type NotificationPayload,
  type NotificationProvider,
} from './notification.service';

jest.mock('../common/utils/pinned-public-fetch', () => ({
  fetchPublicEndpoint: (url: string, init: RequestInit) =>
    global.fetch(url, init),
}));

const url = 'https://wiki.example.com/a_(b)?x=1&y=2';
const encoded = 'https://wiki.example.com/a_%28b%29?x=1&y=2';
const fetchMock = jest.fn();
global.fetch = fetchMock;
const email = {
  renderMonitorAlertEmail: jest.fn(),
} as unknown as EmailTemplateService;
const service = new NotificationService(email);

const payload = (runbookUrl?: string): NotificationPayload => ({
  type: 'monitor_failure',
  title: 'Monitor Down - Checkout',
  message: 'x'.repeat(5000),
  targetName: 'Checkout',
  targetId: 'm1',
  severity: 'error',
  timestamp: new Date('2026-01-01T00:00:00Z'),
  metadata: { runbookUrl },
});

async function send(
  type: NotificationProvider['type'],
  config: Record<string, unknown>,
  runbookUrl: string | undefined = url,
) {
  fetchMock.mockClear();
  await service.sendNotification(
    { id: type, type, config },
    payload(runbookUrl),
  );
  return JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
}

beforeEach(() => {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: () => Promise.resolve('ok'),
    json: () => Promise.resolve({ ok: true }),
  });
});

const slack = { webhookUrl: 'https://hooks.slack.com/services/x' };
const discord = { discordWebhookUrl: 'https://discord.com/api/webhooks/1/x' };
const telegram = { botToken: '1:abc', chatId: '2' };
const teams = {
  teamsWebhookUrl:
    'https://prod-00.westus.environment.api.powerplatform.com:443/powerautomate/x',
};
const webhook = { url: 'https://api.example.com/hook' };

describe('Open runbook in worker alerts', () => {
  it('links it in each chat channel, escaped for that channel', async () => {
    const s = await send('slack', slack);
    expect(s.attachments[0].fields.at(-1).value).toBe(
      `<${encoded.replace('&', '&amp;')}|Open runbook>`,
    );
    const d = await send('discord', discord);
    expect(d.embeds[0].fields[0]).toEqual({
      name: 'Runbook',
      value: `[Open runbook](${encoded})`,
      inline: false,
    });
    const t = await send('telegram', telegram);
    expect(t.text.length).toBeLessThanOrEqual(4096);
    expect(t.text.endsWith(`\n\nOpen runbook: ${url}`)).toBe(true);
    const m = await send('teams', teams);
    expect(m.attachments[0].content.actions).toEqual([
      { type: 'Action.OpenUrl', title: 'Open runbook', url },
    ]);
  });

  it('gives webhooks the address, also to a body template', async () => {
    expect((await send('webhook', webhook)).runbookUrl).toBe(url);
    expect(
      await send('webhook', {
        ...webhook,
        bodyTemplate: '{"runbook":"{{runbookUrl}}"}',
      }),
    ).toEqual({ runbook: url });
  });

  it('sends no link that is not a plain https address', async () => {
    for (const bad of ['http://wiki.example.com', 'https://a:b@x.example']) {
      const m = await send('teams', teams, bad);
      expect(m.attachments[0].content.actions).toBeUndefined();
    }
  });
});
