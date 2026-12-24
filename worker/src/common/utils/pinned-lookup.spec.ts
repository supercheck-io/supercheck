import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import * as net from 'node:net';

describe('connect attempt time', () => {
  // Node's 250 ms default reported a far-away dual-stack target as down, and dropped webhook alerts.
  it('raises the 250 ms per-address default when pinned requests are loaded', () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(250);
    jest.isolateModules(() => {
      require('./pinned-lookup');
    });
    expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(2000);
  });

  it.each([
    [30_000, 2000],
    [6000, 2000],
    [3000, 1000],
    [1000, 333],
    [1000.5, 333],
    [200, 250],
  ])('gives each address of a %s ms check %s ms', (timeoutMs, expected) => {
    const { connectAttemptMs } =
      jest.requireActual<typeof import('./pinned-lookup')>('./pinned-lookup');
    expect(connectAttemptMs(timeoutMs)).toBe(expected);
  });
});
