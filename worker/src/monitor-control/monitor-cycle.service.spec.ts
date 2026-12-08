jest.mock('../monitor/monitor-cycle-warnings', () => ({
  evaluateCycleWarnings: jest.fn().mockResolvedValue(undefined),
}));
const mockEvaluator = {
  isMultiLocationEvaluation: jest.fn(),
  advanceAggregatedAlertState: jest.fn(),
  evaluateAndSendAlert: jest.fn(),
  checkSslExpirationAlert: jest.fn().mockResolvedValue(undefined),
};
jest.mock('../monitor/monitor-evaluator', () => ({
  MonitorEvaluator: jest.fn().mockImplementation(() => mockEvaluator),
  tracksAlertState: jest.fn(),
}));

import { evaluateCycleWarnings } from '../monitor/monitor-cycle-warnings';
import { MonitorCycleService } from './monitor-cycle.service';

const evaluate = evaluateCycleWarnings as jest.Mock;

/** A drizzle-like chain: every builder method returns itself and awaiting it yields the queued rows. */
const chain = (rows: unknown[]) => {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'limit', 'orderBy', 'set'])
    c[m] = jest.fn(() => c);
  c.then = (resolve: (v: unknown) => unknown) => resolve(rows);
  return c;
};

describe('MonitorCycleService.notifyCycle runs the MCP and AI warning evaluation', () => {
  const monitor = {
    id: 'm1',
    type: 'mcp_server',
    config: { mcp: {} },
    deletingAt: null,
  };
  const cycle = {
    id: 'cycle-1',
    scheduledFor: new Date('2026-01-01T00:01:00Z'),
    monitorId: 'm1',
    status: 'closed',
    notifiedAt: null,
    notifyAttempts: 0,
    closedBy: 'deadline',
    expectedLocations: ['eu', 'us', 'eu'],
    evaluation: {
      previousStatus: 'up',
      currentStatus: 'up',
      reason: 'ok',
      avgResponseTimeMs: 5,
    },
  };
  const row = (location: string, over: Record<string, unknown> = {}) => ({
    location,
    isUp: true,
    responseTimeMs: 5,
    checkedAt: new Date(),
    details: { mcp: { toolsHash: 'h' } },
    ...over,
  });

  const alertService = { sendWarning: jest.fn() };

  function build(selects: unknown[][]) {
    const queue = [...selects];
    const db = {
      select: jest.fn(() => chain(queue.shift() ?? [])),
      update: jest.fn(() => chain([])),
    };
    const service = new MonitorCycleService(
      { db } as never,
      alertService as never,
      {} as never,
    );
    return { service, db };
  }

  beforeEach(() => {
    evaluate.mockClear();
    mockEvaluator.evaluateAndSendAlert.mockReset().mockResolvedValue({});
  });

  it('hands the evaluator the frozen row of each expected location, without synthetic rows, keyed by the cycle id', async () => {
    const eu = row('eu');
    const synthetic = row('us', { isUp: false, details: { synthetic: true } });
    const { service, db } = build([[cycle], [monitor], [eu, synthetic]]);

    expect(await service.notifyCycle('cycle-1')).toBe(true);

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledWith(
      db,
      alertService,
      monitor,
      'cycle-1',
      cycle.scheduledFor,
      [eu],
      { complete: false, upResults: [eu] },
    );
  });

  it('an early-closed cycle: the slow regions late rows count for the tool-list input, not for the frozen view', async () => {
    const early = {
      ...cycle,
      closedBy: 'arrival',
      observedLocations: ['eu'],
      missingLocations: ['us'],
      evaluation: { ...cycle.evaluation, observedAt: '2026-01-01T00:01:01Z' },
    };
    const fast = row('eu', { checkedAt: new Date('2026-01-01T00:01:01Z') });
    const late = row('us', { checkedAt: new Date('2026-01-01T00:01:09Z') });
    const { service } = build([[early], [monitor], [fast, late]]);
    await service.notifyCycle('cycle-1');
    const args = evaluate.mock.calls[0];
    expect(args[5]).toEqual([fast]);
    expect(args[6]).toMatchObject({ complete: true });
    expect(args[6].upResults).toHaveLength(2);
  });

  it("alerts from this cycle's newest result row", async () => {
    const { service } = build([
      [cycle],
      [monitor],
      [row('eu', { id: 'r-eu' })],
    ]);
    await service.notifyCycle('cycle-1');
    expect(mockEvaluator.evaluateAndSendAlert).toHaveBeenCalledWith(
      expect.objectContaining({ resultId: 'r-eu' }),
    );
  });

  it('still evaluates when alert delivery failed, so a redelivery cannot skip it', async () => {
    mockEvaluator.evaluateAndSendAlert.mockResolvedValue({
      deliveryFailed: true,
    });
    const { service } = build([[cycle], [monitor], [row('eu')]]);
    expect(await service.notifyCycle('cycle-1')).toBe(false);
    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      monitor,
      'cycle-1',
      cycle.scheduledFor,
      [expect.objectContaining({ location: 'eu' })],
      expect.objectContaining({ complete: false }),
    );
  });

  it('evaluates once per notification and leaves the cycle key to make a repeat harmless', async () => {
    const eu = row('eu');
    const first = build([[cycle], [monitor], [eu]]);
    await first.service.notifyCycle('cycle-1');
    const second = build([[cycle], [monitor], [eu]]);
    await second.service.notifyCycle('cycle-1');
    expect(evaluate.mock.calls.map((c) => c[3])).toEqual([
      'cycle-1',
      'cycle-1',
    ]);
  });

  it('passes each cycle its own scheduled time, so an older cycle redelivered later is recognisably older', async () => {
    const older = {
      ...cycle,
      id: 'cycle-N',
      scheduledFor: new Date('2026-01-01T00:00:00Z'),
    };
    const newer = {
      ...cycle,
      id: 'cycle-N1',
      scheduledFor: new Date('2026-01-01T00:01:00Z'),
    };
    await build([[newer], [monitor], [row('eu')]]).service.notifyCycle(
      'cycle-N1',
    );
    await build([[older], [monitor], [row('eu')]]).service.notifyCycle(
      'cycle-N',
    );
    const [first, second] = evaluate.mock.calls;
    expect(first[3]).toBe('cycle-N1');
    expect(second[3]).toBe('cycle-N');
    expect((second[4] as Date).getTime()).toBeLessThan(
      (first[4] as Date).getTime(),
    );
  });

  it.each([
    ['no cycle', [[]]],
    ['an open cycle', [[{ ...cycle, status: 'open' }]]],
    ['an already notified cycle', [[{ ...cycle, notifiedAt: new Date() }]]],
    ['a cycle without an evaluation', [[{ ...cycle, evaluation: null }]]],
    ['a missing monitor', [[cycle], []]],
    [
      'a monitor being deleted',
      [[cycle], [{ ...monitor, deletingAt: new Date() }]],
    ],
  ])('does not evaluate for %s', async (_name, selects) => {
    const { service } = build(selects);
    expect(await service.notifyCycle('cycle-1')).toBe(false);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('names a one-location outage without a 1/1 ratio, and keeps N/M for more', () => {
    const { service } = build([]);
    const reason = (
      status: 'down' | 'up',
      missing: string[],
      expected: string[],
      upCount: number,
    ) =>
      (
        service as unknown as {
          buildReason(
            decision: {
              status: 'down' | 'up';
              missing: string[];
              closedBy: 'deadline' | 'arrival';
            },
            expected: string[],
            upCount: number,
          ): string;
        }
      ).buildReason(
        { status, missing, closedBy: 'deadline' },
        expected,
        upCount,
      );

    expect(reason('down', [], ['eu'], 0)).toBe('Monitor is down in 1 location');
    expect(reason('up', [], ['eu'], 1)).toBe('Monitor has recovered');
    expect(reason('down', ['us'], ['eu', 'us'], 1)).toBe(
      'Monitor is down in 1/2 locations (no results from us)',
    );
    expect(reason('up', [], ['eu', 'us'], 1)).toBe(
      'Monitor has recovered (1/2 locations up)',
    );
  });
});
