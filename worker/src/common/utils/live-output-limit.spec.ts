import { LIVE_OUTPUT_MAX_BYTES, limitLiveOutput } from './live-output-limit';

it('stops live output at the limit and says so once', async () => {
  const sent: string[] = [];
  const publish = limitLiveOutput((text) => {
    sent.push(text);
    return Promise.resolve();
  });
  // Two bytes each, so 64 KiB.
  const chunk = 'é'.repeat(32 * 1024);
  // Not awaited one by one, as in a run.
  await Promise.all(Array.from({ length: 400 }, () => publish(chunk)));
  const all = sent.join('');
  const bytes = Buffer.byteLength(all);
  expect(bytes).toBeGreaterThanOrEqual(LIVE_OUTPUT_MAX_BYTES);
  expect(bytes).toBeLessThan(LIVE_OUTPUT_MAX_BYTES + 64 * 1024);
  expect(all.match(/live output stopped/g)).toHaveLength(1);
  expect(all.endsWith('the run continues]\n')).toBe(true);
});
