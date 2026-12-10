import { k6DeadlineFromScript } from './k6-deadline';

const wrap = (opts: string) =>
  `export const options = ${opts}; export default function () {}`;
const EXTRA = 60_000 + 60_000 + 60_000 + 300_000; // setup + teardown + graceful windows + margin

describe('k6DeadlineFromScript', () => {
  it('bounds the setup-hang script near its planned duration', () => {
    const script = `export const options={vus:1,duration:'1s'}; export function setup(){ for(;;){} }`;
    expect(k6DeadlineFromScript(script)).toBe(1_000 + EXTRA);
  });

  it('sums literal stages', () => {
    expect(
      k6DeadlineFromScript(
        wrap(
          `{ stages: [{ duration: '30s', target: 5 }, { duration: '1m', target: 0 }] }`,
        ),
      ),
    ).toBe(90_000 + EXTRA);
  });

  it('honours literal setupTimeout and teardownTimeout', () => {
    expect(
      k6DeadlineFromScript(
        wrap(`{ duration: '10s', setupTimeout: '5m', teardownTimeout: '10s' }`),
      ),
    ).toBe(10_000 + 300_000 + 10_000 + 60_000 + 300_000);
  });

  it.each([
    [
      'scenarios',
      `{ scenarios: { a: { executor: 'constant-vus', vus: 1, duration: '1m' } } }`,
    ],
    ['dynamic duration', `{ duration: process.env.D }`],
    ['spread', `{ ...base, duration: '1m' }`],
    ['no duration', `{ vus: 1, iterations: 10 }`],
    ['graceful override', `{ duration: '1m', gracefulStop: '10m' }`],
    [
      'both stages and duration',
      `{ duration: '1m', stages: [{ duration: '1m', target: 1 }] }`,
    ],
    ['empty stages', `{ stages: [] }`],
    ['dynamic stage', `{ stages: [{ duration: d, target: 1 }] }`],
    [
      'stage spread',
      `{ stages: [{ duration: '1m', ...{ duration: '30m' }, target: 1 }] }`,
    ],
    [
      'stage computed key',
      `{ stages: [{ duration: '1m', ['dura' + 'tion']: '30m', target: 1 }] }`,
    ],
  ])('returns undefined for %s', (_n, opts) => {
    expect(k6DeadlineFromScript(wrap(opts))).toBeUndefined();
  });

  it('returns undefined when options is mutated, not exported, or its stage repeats duration', () => {
    expect(
      k6DeadlineFromScript(
        `${wrap(`{ duration: '10s' }`)}; options.duration = '50m';`,
      ),
    ).toBeUndefined();
    expect(
      k6DeadlineFromScript(
        `const options = { duration: '30s' }; export default function () {}`,
      ),
    ).toBeUndefined();
    expect(
      k6DeadlineFromScript(
        wrap(`{ stages: [{ duration: '1m', duration: '1h', target: 1 }] }`),
      ),
    ).toBe(3_600_000 + EXTRA);
  });

  it('reads numeric milliseconds and mixed units', () => {
    expect(k6DeadlineFromScript(wrap(`{ duration: 10000 }`))).toBe(
      10_000 + EXTRA,
    );
    expect(k6DeadlineFromScript(wrap(`{ duration: '1h30m' }`))).toBe(
      5_400_000 + EXTRA,
    );
  });

  it('returns undefined without options or on unparsable source', () => {
    expect(
      k6DeadlineFromScript('export default function () {}'),
    ).toBeUndefined();
    expect(k6DeadlineFromScript('const x: number = 1;')).toBeUndefined();
  });
});
