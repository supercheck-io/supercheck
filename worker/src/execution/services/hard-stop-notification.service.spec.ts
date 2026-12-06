import { HardStopNotificationService } from './hard-stop-notification.service';
import { inFlightCount } from '../../common/shutdown-intake';
import * as smtp from '../../common/utils/smtp-transport';

jest.mock('../../common/utils/smtp-transport', () => ({
  sendMailToRecipients: jest.fn(),
  closeSmtpTransport: jest.fn(),
}));

const send = smtp.sendMailToRecipients as jest.Mock;

function build(name = 'Acme') {
  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
  };
  const adminRows = [{ email: 'owner@acme.test' }];
  const chain: Record<string, jest.Mock> = {};
  chain.from = jest.fn(() => chain);
  chain.innerJoin = jest.fn(() => chain);
  chain.where = jest.fn().mockResolvedValue(adminRows);
  const db = {
    query: {
      organization: {
        findFirst: jest.fn().mockResolvedValue({ name }),
      },
      billingSettings: { findFirst: jest.fn().mockResolvedValue(undefined) },
    },
    select: jest.fn(() => chain),
  };
  const service = new HardStopNotificationService(
    db as never,
    { getClient: () => redis } as never,
  );
  return { service, redis };
}

describe('HardStopNotificationService', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sends through the shared transport with a [Supercheck] subject', async () => {
    send.mockResolvedValue({ sentCount: 1, failedRecipients: [], errors: {} });
    const { service, redis } = build();
    await expect(service.notify('org-1', 'run-1', 'limit')).resolves.toEqual({
      sent: true,
    });
    const [recipients, message] = send.mock.calls[0];
    expect(recipients).toEqual(['owner@acme.test']);
    expect(message.subject).toBe(
      '[Supercheck] Execution blocked: spending limit reached (Acme)',
    );
    expect(redis.set).toHaveBeenCalledWith(
      expect.any(String),
      '1',
      'EX',
      expect.any(Number),
      'NX',
    );
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('sends one email when several runs are blocked at once', async () => {
    send.mockResolvedValue({ sentCount: 1, failedRecipients: [], errors: {} });
    const { service, redis } = build();
    let taken = false;
    redis.set.mockImplementation(async () =>
      taken ? null : ((taken = true), 'OK'),
    );
    await Promise.all(
      [1, 2, 3].map((n) => service.notify('org-1', `run-${n}`, 'limit')),
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rate limits per spending cap, so a raised cap that is hit again sends a new email', async () => {
    send.mockResolvedValue({ sentCount: 1, failedRecipients: [], errors: {} });
    const { service, redis } = build();
    await service.notify(
      'org-1',
      'run-1',
      'Monthly spending limit of $50.00 reached. Current spending: $50.10.',
    );
    await service.notify(
      'org-1',
      'run-2',
      'Monthly spending limit of $80.00 reached. Current spending: $80.20.',
    );
    await service.notify(
      'org-1',
      'run-3',
      'Monthly spending limit of $80.00 reached. Current spending: $81.00.',
    );
    const keys = redis.set.mock.calls.map(([key]) => key);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toBe(keys[2]);
  });

  it('escapes the organization name and tells admins only the owner can raise the cap', async () => {
    send.mockResolvedValue({ sentCount: 1, failedRecipients: [], errors: {} });
    const { service } = build('<a href="https://evil.test">x</a>');
    await service.notify(
      'org-1',
      'run-1',
      'Monthly spending limit of $5.00 reached.',
    );
    const [, message] = send.mock.calls[0];
    expect(message.html).not.toContain('<a href="https://evil.test">');
    expect(message.html).toContain(
      '&lt;a href=&quot;https://evil.test&quot;&gt;',
    );
    expect(message.html).toContain('The organization owner can raise');
  });

  it('does not set the rate limit when nobody was reached', async () => {
    send.mockResolvedValue({
      sentCount: 0,
      failedRecipients: ['owner@acme.test'],
      errors: { 'owner@acme.test': 'down' },
    });
    const { service, redis } = build();
    await expect(service.notify('org-1', 'run-1', 'limit')).resolves.toEqual({
      sent: false,
    });
    // The claim is released so a later blocked run can try again.
    expect(redis.del).toHaveBeenCalled();
  });

  it('counts a pending notification as in-flight work so the shutdown drain waits for it', async () => {
    send.mockResolvedValue({ sentCount: 1, failedRecipients: [], errors: {} });
    const { service, redis } = build();
    let release!: (value?: unknown) => void;
    redis.set.mockReturnValue(
      new Promise<string>((r) => (release = () => r('OK'))),
    );
    const before = inFlightCount();

    const pending = service.notify('org-1', 'run-1', 'limit');
    expect(inFlightCount()).toBe(before + 1);
    release(0);
    await pending;
    expect(inFlightCount()).toBe(before);
  });

  it('closes the shared transport on module destroy', () => {
    build().service.onApplicationShutdown();
    expect(smtp.closeSmtpTransport).toHaveBeenCalledTimes(1);
  });
});
