import { LIVE_OUTPUT_MAX_CHARS, limitLiveOutput } from './live-output-limit';

it('stops live output at the limit and says so once', async () => {
  const sent: string[] = [];
  const publish = limitLiveOutput((text) => {
    sent.push(text);
    return Promise.resolve();
  });
  const chunk = 'x'.repeat(64 * 1024);
  // Not awaited one by one, as in a run.
  await Promise.all(Array.from({ length: 400 }, () => publish(chunk)));
  const all = sent.join('');
  expect(all.length).toBeGreaterThanOrEqual(LIVE_OUTPUT_MAX_CHARS);
  expect(all.length).toBeLessThan(LIVE_OUTPUT_MAX_CHARS + 2 * chunk.length);
  expect(all.match(/live output stopped/g)).toHaveLength(1);
  expect(all.endsWith('the run continues]\n')).toBe(true);
});
