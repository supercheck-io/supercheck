import { monitorDownReason } from './monitor-down-reason';
import type { MonitorResultDetails } from '../db/schema';

const failed = (location: string, details?: MonitorResultDetails) => ({
  location,
  details,
});
const one = { down: 1, total: 1 };

describe('monitorDownReason', () => {
  it('gives the cause for one location, as the docs show', () => {
    expect(
      monitorDownReason(
        [failed('eu', { errorMessage: 'Connection timeout after 10000ms' })],
        one,
        '',
      ),
    ).toBe('Connection timeout after 10000ms');
  });

  it('counts the locations and names the first known cause for several', () => {
    expect(
      monitorDownReason(
        [failed('eu'), failed('us', { errorMessage: 'Connection refused' })],
        { down: 3, total: 4 },
        ' (no results from ap)',
      ),
    ).toBe(
      'Monitor is down in 3/4 locations (no results from ap). us: Connection refused',
    );
  });

  it('only counts the locations when no result says why', () => {
    expect(monitorDownReason([], one, ' (no results from eu)')).toBe(
      'Monitor is down in 1 location (no results from eu)',
    );
    expect(
      monitorDownReason([failed('eu', {})], { down: 1, total: 2 }, ''),
    ).toBe('Monitor is down in 1/2 locations');
  });

  it('leaves out the page content a keyword check quotes', () => {
    expect(
      monitorDownReason(
        [
          failed('eu', {
            errorMessage:
              "Keyword 'OK' not found in response body. Response: <p>private\ncustomer data</p>",
          }),
        ],
        one,
        '',
      ),
    ).toBe("Keyword 'OK' not found in response body");
  });

  it('names a failed Playwright test without its output', () => {
    expect(
      monitorDownReason(
        [
          failed('eu', {
            testTitle: 'Checkout',
            errorMessage: 'pod 10.0.0.3 exited: private output',
          }),
        ],
        one,
        '',
      ),
    ).toBe('Test "Checkout" failed');
    expect(
      monitorDownReason(
        [
          failed('eu', {
            errorType: 'execution_error',
            errorMessage: 'Synthetic test execution error: 10.0.0.3 refused',
          }),
        ],
        one,
        '',
      ),
    ).toBe('Monitor is down in 1 location');
  });

  it('keeps the cause on one line and within 300 characters', () => {
    const reason = monitorDownReason(
      [failed('eu', { errorMessage: `a\n  b ${'x'.repeat(400)}` })],
      one,
      '',
    );
    expect(reason.startsWith('a b xxx')).toBe(true);
    expect(reason).toHaveLength(301);
  });
});
