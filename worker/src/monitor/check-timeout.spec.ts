import { checkTimeoutSeconds } from './monitor.service';
import { TIMEOUTS_SECONDS } from '../common/constants/timeouts.constants';

describe('checkTimeoutSeconds', () => {
  it('uses the configured timeout, or the fallback when none is set', () => {
    expect(checkTimeoutSeconds(45, 30)).toBe(45);
    expect(checkTimeoutSeconds(undefined, 30)).toBe(30);
  });

  it('caps an older, longer stored timeout at the per-check ceiling the app deadline is sized for', () => {
    expect(TIMEOUTS_SECONDS.MONITOR_CHECK_MAX).toBe(300);
    expect(checkTimeoutSeconds(3600, 30)).toBe(300);
  });
});
