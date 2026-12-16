import { parsePositiveIntEnv } from './positive-int-env';

describe('parsePositiveIntEnv', () => {
  it('accepts whole positive integers, trimmed', () => {
    expect(parsePositiveIntEnv('300000', 1)).toBe(300000);
    expect(parsePositiveIntEnv(' 42 ', 1)).toBe(42);
  });

  it.each([
    undefined,
    '',
    'abc',
    '-5',
    '0',
    '5m',
    '3600s',
    '1.5',
    '9'.repeat(20),
  ])('falls back for %p', (raw) => expect(parsePositiveIntEnv(raw, 7)).toBe(7));
});
