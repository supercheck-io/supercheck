import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DbService } from '../db/db.service';
import { IncidentSignalOutboxService } from './incident-signal-outbox.service';

describe('IncidentSignalOutboxService', () => {
  const write = jest.fn();
  const values = jest.fn((_row: unknown) => ({ onConflictDoNothing: write }));
  const insert = jest.fn(() => ({ values }));
  const get = jest.fn();
  const outbox = new IncidentSignalOutboxService(
    { get } as unknown as ConfigService,
    { db: { insert } } as unknown as DbService,
  );
  const at = '2026-01-01T00:00:00.000Z';
  const failure = {
    sourceType: 'monitor' as const,
    sourceId: 'monitor-1',
    type: 'monitor_failure' as const,
    message: 'down',
    firedAt: at,
  };
  const recovery = {
    sourceType: 'monitor' as const,
    sourceId: 'monitor-1',
    recoveredAt: at,
  };

  beforeEach(() => {
    jest.resetAllMocks();
    insert.mockReturnValue({ values });
    values.mockReturnValue({ onConflictDoNothing: write });
    write.mockResolvedValue(undefined);
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('writes failures and recoveries with the time of their check', async () => {
    await expect(outbox.enqueueSourceFailure(failure)).resolves.toBe(true);
    await expect(outbox.enqueueSourceRecovery(recovery)).resolves.toBe(true);
    expect(values.mock.calls.map(([row]) => row)).toEqual([
      {
        monitorId: 'monitor-1',
        kind: 'failure',
        message: 'down',
        observedAt: new Date(at),
      },
      { monitorId: 'monitor-1', kind: 'recovery', observedAt: new Date(at) },
    ]);
  });

  it('writes nothing for alert rows, or while incidents are off', async () => {
    await outbox.enqueueAlertHistoryRows();
    get.mockReturnValue('false');
    await expect(outbox.enqueueSourceFailure(failure)).resolves.toBe(true);
    expect(insert).not.toHaveBeenCalled();
  });

  it('retries a failed write, and reports one that keeps failing', async () => {
    write.mockRejectedValueOnce(new Error('connection reset'));
    const recovered = outbox.enqueueSourceFailure(failure);
    await jest.runAllTimersAsync();
    await expect(recovered).resolves.toBe(true);
    expect(write).toHaveBeenCalledTimes(2);

    write.mockClear().mockRejectedValue(new Error('connection reset'));
    const lost = outbox.enqueueSourceFailure(failure);
    await jest.runAllTimersAsync();
    await expect(lost).resolves.toBe(false);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['driver error', { code: '42P01' }],
    ['wrapped by drizzle', { cause: { code: '42P01' } }],
  ])(
    'counts a signal as handled while the app has not created the table (%s)',
    async (_name, detail) => {
      write.mockRejectedValue(Object.assign(new Error('missing'), detail));
      await expect(outbox.enqueueSourceFailure(failure)).resolves.toBe(true);
      expect(write).toHaveBeenCalledTimes(1);
    },
  );
});
