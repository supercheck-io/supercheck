import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type * as schema from '../db/schema';
import {
  classifyStaleLocations,
  evaluateStaleLocations,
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
  /** select() answers in call order: monitor, newest rows, [cross-check count per stale candidate], dispatch's monitor row. */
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

  it('stores the stale set and warns once for a silent location', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(40) },
      ],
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
      [{ n: 1 }, { n: 1 }, { n: 1 }],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
    expect(alerts.sendWarning).not.toHaveBeenCalled();
  });

  it('flags a location already silent past the lookback at release time', async () => {
    const { db } = fakeDb([
      [monitor],
      [{ location: 'eu', lastSeen: ago(1) }],
      [{ location: 'apac', lastSeen: ago(500) }],
      [{ n: 3 }],
      [{ n: 50 }],
      [monitorRow],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(alerts.sendWarning).toHaveBeenCalledWith(
      monitorRow,
      'location_stale',
      expect.stringContaining('apac'),
      `location_stale:apac:${ago(500).getTime()}`,
    );
  });

  it('does not flag a location re-added after a long absence (no placeholder rows since)', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [{ location: 'eu', lastSeen: ago(1) }],
      [{ location: 'apac', lastSeen: ago(500) }],
      [{ n: 0 }],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
    expect(alerts.sendWarning).not.toHaveBeenCalled();
  });

  it('skips the long-silence fallback for an already flagged location', async () => {
    const { db, update } = fakeDb([
      [
        {
          ...monitor,
          config: {
            ...config,
            staleLocations: { apac: ago(500).toISOString() },
          },
        },
      ],
      [{ location: 'eu', lastSeen: ago(1) }],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
  });

  it('leaves a location with no result ever unflagged', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [{ location: 'eu', lastSeen: ago(1) }],
      [],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
  });

  it('sends a recovery notice once the location reports again, and clears the state', async () => {
    const lastSeen = ago(60).toISOString();
    const { db, update } = fakeDb([
      [
        {
          ...monitor,
          config: { ...config, staleLocations: { apac: lastSeen } },
        },
      ],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(2) },
      ],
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

  it('does nothing when every location is fresh', async () => {
    const { db, update } = fakeDb([
      [monitor],
      [
        { location: 'eu', lastSeen: ago(1) },
        { location: 'apac', lastSeen: ago(2) },
      ],
    ]);
    await evaluateStaleLocations(db, alerts, 'm1');
    expect(update).not.toHaveBeenCalled();
    expect(alerts.sendWarning).not.toHaveBeenCalled();
  });
});
