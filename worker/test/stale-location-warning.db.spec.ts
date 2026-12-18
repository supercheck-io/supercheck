import { randomUUID } from 'node:crypto';
import postgres = require('postgres');
import { drizzle } from 'drizzle-orm/postgres-js';
import { evaluateStaleLocations } from '../src/monitor/stale-location-warning';
import { warningEpisodeUuid } from '../src/monitor/services/monitor-alert.service';

const MIN = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);

/** Real queries against a scratch database: the WHERE filters the unit spec's fake cannot see. */
describe('evaluateStaleLocations (database)', () => {
  let maintenance: postgres.Sql;
  let client: postgres.Sql;
  let db: ReturnType<typeof drizzle>;
  let name: string;
  const sendWarning = jest.fn().mockResolvedValue({});

  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL)
      throw new Error('TEST_DATABASE_URL required');
    maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
    name = `stale_${randomUUID().replaceAll('-', '')}`;
    await maintenance.unsafe(`CREATE DATABASE "${name}"`);
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.pathname = `/${name}`;
    client = postgres(url.toString(), { max: 1 });
    // drizzle() makes the client pass jsonb parameters through unchanged: build it before any seeding.
    db = drizzle(client);
    await client.unsafe(`
      CREATE TABLE monitors (id uuid PRIMARY KEY, name text, type text, target text, project_id uuid,
        frequency_minutes int, config jsonb, alert_config jsonb, deleting_at timestamptz, updated_at timestamptz);
      CREATE TABLE monitor_results (monitor_id uuid, location text, checked_at timestamptz, details jsonb);
      CREATE TABLE monitor_cycles (monitor_id uuid, scheduled_for timestamptz, expected_locations jsonb);
      CREATE TABLE alert_history (monitor_id uuid, outage_key uuid, status text);`);
  }, 30000);

  afterAll(async () => {
    await client.end();
    await maintenance.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    await maintenance.end();
  });

  beforeEach(() => sendWarning.mockClear());

  async function seed(
    config: object,
    results: [string, number, object?][],
    cycles: [number, string[]][] = [],
  ) {
    const id = randomUUID();
    await client`INSERT INTO monitors VALUES (${id}, 'M', 'http_request', 'https://x.example.com', ${randomUUID()}, 10,
      ${JSON.stringify(config)}::jsonb, '{"enabled":true}'::jsonb, null, null)`;
    for (const [location, minutes, details] of results)
      await client`INSERT INTO monitor_results VALUES (${id}, ${location}, ${ago(minutes).toISOString()}::timestamptz, ${JSON.stringify(details ?? {})}::jsonb)`;
    for (const [minutes, locations] of cycles)
      await client`INSERT INTO monitor_cycles VALUES (${id}, ${ago(minutes).toISOString()}::timestamptz, ${JSON.stringify(locations)}::jsonb)`;
    return id;
  }
  const run = (id: string) =>
    evaluateStaleLocations(db as never, { sendWarning }, id);
  const stored = async (id: string) =>
    (await client`SELECT config FROM monitors WHERE id = ${id}`)[0].config
      .staleLocations;
  const cfg = {
    locationConfig: { enabled: true, locations: ['eu', 'apac'], threshold: 50 },
  };
  const eu = (count: number): [string, number][] =>
    Array.from({ length: count }, (_, i): [string, number] => [
      'eu',
      i * 10 + 1,
    ]);

  it('flags a silent location and counts only real results in the current interval', async () => {
    const id = await seed(cfg, [...eu(4), ['apac', 45]]);
    await run(id);
    expect(Object.keys(await stored(id))).toEqual(['apac']);
    expect(sendWarning).toHaveBeenCalledTimes(1);
  });

  it('does not count placeholder rows or results from before the current interval', async () => {
    const id = await seed(cfg, [
      ['apac', 95],
      ['eu', 1],
      ['eu', 11, { synthetic: true }],
      ['eu', 21, { synthetic: true }],
      ['eu', 31, { synthetic: true }],
      // from before a frequency change or a pause: older than 4 intervals, so no evidence about now
      ['eu', 70],
      ['eu', 80],
      ['eu', 90],
    ]);
    await run(id);
    expect(await stored(id)).toBeUndefined();
    expect(sendWarning).not.toHaveBeenCalled();
  });

  it('ignores the result a re-added location had before it was removed', async () => {
    const id = await seed(
      cfg,
      [...eu(5), ['apac', 45]],
      [
        [40, ['eu']],
        [1, ['eu', 'apac']],
      ],
    );
    await run(id);
    expect(await stored(id)).toBeUndefined();
  });

  it('does not flag a location re-added after the newest cycle was created', async () => {
    const id = await seed(cfg, [...eu(5), ['apac', 45]], [[0.5, ['eu']]]);
    await client`UPDATE monitors SET updated_at = ${ago(0.3).toISOString()}::timestamptz WHERE id = ${id}`;
    await run(id);
    expect(await stored(id)).toBeUndefined();
  });

  it('flags a location that never reported once it has been expected for 3 intervals', async () => {
    const id = await seed(cfg, eu(5), [
      [45, ['eu', 'apac']],
      [1, ['eu', 'apac']],
    ]);
    await run(id);
    expect(Object.keys(await stored(id))).toEqual(['apac']);
  });

  it('sends the recovery notice only when the stale notice was delivered', async () => {
    const stale = ago(60).toISOString();
    const delivered = await seed({ ...cfg, staleLocations: { apac: stale } }, [
      ...eu(2),
      ['apac', 1],
    ]);
    const held = await seed({ ...cfg, staleLocations: { apac: stale } }, [
      ...eu(2),
      ['apac', 1],
    ]);
    await client`INSERT INTO alert_history VALUES (${delivered}, ${warningEpisodeUuid(`location_stale:apac:${Date.parse(stale)}`)}, 'sent')`;
    await run(held);
    expect(await stored(held)).toBeUndefined();
    expect(sendWarning).not.toHaveBeenCalled();
    await run(delivered);
    expect(await stored(delivered)).toBeUndefined();
    expect(sendWarning).toHaveBeenCalledTimes(1);
  });
});
