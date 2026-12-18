import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type * as schema from '../db/schema';
import {
  classifyStaleLocations,
  evaluateStaleLocations,
  expectedSinceByLocation,
} from './stale-location-warning';

const MIN = 60_000;
const now = Date.parse('2026-12-18T12:00:00Z');
const ago = (minutes: number) => new Date(now - minutes * MIN);

describe('classifyStaleLocations', () => {
  const expected = ['eu', 'apac'];

  it('marks a location silent for over 3 intervals, once', () => {
    const seen = new Map([
      ['eu', ago(1)],
      ['apac', ago(31)],
    ]);
    const first = classifyStaleLocations(expected, seen, {}, 10 * MIN, now);
    expect(first.newlyStale).toEqual(['apac']);
    expect(first.stale).toEqual({ apac: ago(31).toISOString() });
    const again = classifyStaleLocations(
      expected,
      seen,
      first.stale,
      10 * MIN,
      now,
    );
    expect(again.newlyStale).toEqual([]);
    expect(again.stale).toEqual(first.stale);
  });

  it('is not stale at exactly 3 intervals or with no result at all', () => {
    const seen = new Map([['eu', ago(30)]]);
    const r = classifyStaleLocations(expected, seen, {}, 10 * MIN, now);
    expect(r.newlyStale).toEqual([]);
    expect(r.stale).toEqual({});
  });

  it('keeps a flagged location flagged when its rows aged out of the lookback', () => {
    const previous = { apac: ago(5000).toISOString() };
    const r = classifyStaleLocations(
      expected,
      new Map([['eu', ago(1)]]),
      previous,
      10 * MIN,
      now,
    );
    expect(r.stale).toEqual(previous);
    expect(r.recovered).toEqual([]);
  });

  it('recovers only once back within 2 intervals (no flapping in between)', () => {
    const previous = { apac: ago(60).toISOString() };
    const between = classifyStaleLocations(
      expected,
      new Map([['apac', ago(25)]]),
      previous,
      10 * MIN,
      now,
    );
    expect(between.recovered).toEqual([]);
    expect(between.stale).toEqual(previous);
    const back = classifyStaleLocations(
      expected,
      new Map([['apac', ago(5)]]),
      previous,
      10 * MIN,
      now,
    );
    expect(back.recovered).toEqual(['apac']);
    expect(back.stale).toEqual({});
  });
});

describe('expectedSinceByLocation', () => {
  it('starts at the first cycle after the newest one that lacked the location', () => {
    const both = ['eu', 'apac'];
    const since = expectedSinceByLocation(
      [
        { scheduledFor: ago(50), expectedLocations: both },
        { scheduledFor: ago(40), expectedLocations: ['eu'] },
        { scheduledFor: ago(30), expectedLocations: both },
        { scheduledFor: ago(20), expectedLocations: both },
      ],
      both,
    );
    expect(since.get('eu')).toEqual(ago(50));
    expect(since.get('apac')).toEqual(ago(30));
  });

  it('has no start for a location no cycle expected', () => {
    expect(
      expectedSinceByLocation(
        [{ scheduledFor: ago(5), expectedLocations: ['eu'] }],
        ['eu', 'apac'],
      ).has('apac'),
    ).toBe(false);
  });
});

describe('evaluateStaleLocations', () => {
  const monitorRow = {
    id: 'm1',
    name: 'M',
    type: 'http_request',
    target: 'https://x.example.com',
    projectId: 'p1',
    alertConfig: { enabled: true },
    deletingAt: null,
  };
  /** select() answers in call order: monitor, newest rows, cycles, [confirmation per candidate], [delivered stale notice per recovery], dispatch's monitor row. */
  function fakeDb(answers: object[][]) {
    const update = jest.fn(() => ({
      set: jest.fn(() => ({ where: () => Promise.resolve() })),
    }));
    const select = jest.fn(() => {
      const rows = answers.shift() ?? [];
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.groupBy = () => Promise.resolve(rows);
      chain.orderBy = () => Promise.resolve(rows);
      chain.limit = () => Promise.resolve(rows);
      chain.then = (res: (v: unknown) => void) => res(rows);
      return chain;
    });
    return {
      db: { select, update } as unknown as PostgresJsDatabase<typeof schema>,
      update,
    };
  }
  const alerts = { sendWarning: jest.fn().mockResolvedValue({}) };
  const config = {
    locationConfig: { enabled: true, locations: ['eu', 'apac'], threshold: 50 },
  };
  const monitor = { type: 'http_request', frequencyMinutes: 10, config };
  beforeEach(() => {
    alerts.sendWarning.mockClear();
    jest.useFakeTimers().setSystemTime(now);
  });
  afterEach(() => jest.useRealTimers());

  const both = ['eu', 'apac'];
  const stored = (staleLocations: Record<string, string>) => ({
    ...monitor,
    config: { ...config, staleLocations },
  });

  it('stores the stale set and warns once for a silent location', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(40) },
      ],
      [],
      [{ n: 4 }, { n: 1 }],
      [monitorRow],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(alerts.sendWarning).toHaveBeenCalledTimes(1);
    expect(alerts.sendWarning).toHaveBeenCalledWith(
      monitorRow,
      'location_stale',
      expect.stringContaining('apac'),
      `location_stale:apac:${ago(40).getTime()}`,
    );
  });

  it('does not flag a location the others have not out-run (resume, new frequency)', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(40) },
      ],
      [],
      [{ n: 1 }, { n: 1 }, { n: 1 }],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
    expect(alerts.sendWarning).not.toHaveBeenCalled();
  });

  it('flags a location that never reported, 3 intervals after it became expected', async () => {
    const { db } = fakeDb([
      [monitor],
      [{ location: 'eu', lastSeen: ago(1) }],
      [{ scheduledFor: ago(100), expectedLocations: both }],
      [{ n: 5 }],
      [monitorRow],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(alerts.sendWarning).toHaveBeenCalledWith(
      monitorRow,
      'location_stale',
      expect.stringContaining('apac'),
      `location_stale:apac:${ago(100).getTime()}`,
    );
  });

  it('does not flag a never-reporting location that was only just added', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [{ location: 'eu', lastSeen: ago(1) }],
      [
        { scheduledFor: ago(30), expectedLocations: ['eu'] },
        { scheduledFor: ago(2), expectedLocations: both },
      ],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
  });

  it('ignores the result a re-added location had before it was removed', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(60) },
      ],
      [
        { scheduledFor: ago(50), expectedLocations: ['eu'] },
        { scheduledFor: ago(1), expectedLocations: both },
      ],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
    expect(alerts.sendWarning).not.toHaveBeenCalled();
  });

  it('does not flag a location re-added after the newest cycle was created', async () => {
    const { db, update } = fakeDb([
      [{ ...monitor, updatedAt: ago(0.3) }],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(60) },
      ],
      [{ scheduledFor: ago(0.5), expectedLocations: ['eu'] }],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
    expect(alerts.sendWarning).not.toHaveBeenCalled();
  });

  it('still flags a region left out of every cycle when the config is older than the cycles', async () => {
    const { db } = fakeDb([
      [{ ...monitor, updatedAt: ago(200) }],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(60) },
      ],
      [{ scheduledFor: ago(0.5), expectedLocations: ['eu'] }],
      [{ n: 4 }],
      [monitorRow],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(alerts.sendWarning).toHaveBeenCalledTimes(1);
  });

  it('keeps a flagged location flagged without a new result, even when it was re-added', async () => {
    const { db, update } = fakeDb([
      [stored({ apac: ago(500).toISOString() })],
      [{ location: 'eu', lastSeen: ago(1) }],
      [{ scheduledFor: ago(1), expectedLocations: both }],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
  });

  it('sends a recovery notice once the location reports again, and clears the state', async () => {
    const lastSeen = ago(60).toISOString();
    const { db, update } = fakeDb([
      [stored({ apac: lastSeen })],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(2) },
      ],
      [],
      [{ n: 1 }],
      [monitorRow],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(alerts.sendWarning).toHaveBeenCalledWith(
      monitorRow,
      'location_stale',
      expect.stringContaining('reporting results again'),
      `location_stale:apac:${Date.parse(lastSeen)}:recovered`,
    );
  });

  it('clears the state without a recovery notice when the stale notice was never delivered', async () => {
    const { db, update } = fakeDb([
      [stored({ apac: ago(60).toISOString() })],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(2) },
      ],
      [],
      [{ n: 0 }],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(alerts.sendWarning).not.toHaveBeenCalled();
  });

  it('does nothing when every location is fresh', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(2) },
      ],
      [],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
    expect(alerts.sendWarning).not.toHaveBeenCalled();
  });
});
