/** About as much as the stored console keeps. */
export const LIVE_OUTPUT_MAX_CHARS = 10 * 1024 * 1024;

/**
 * Wraps the publisher of one run's live console. That output goes through the shared Redis and is not waited for,
 * so a script that never stops printing would otherwise pile up in the worker's memory.
 */
export function limitLiveOutput(
  publish: (text: string) => Promise<void>,
): (text: string) => Promise<void> {
  let sent = 0;
  return async (text) => {
    if (sent >= LIVE_OUTPUT_MAX_CHARS) return;
    sent += text.length;
    await publish(
      sent < LIVE_OUTPUT_MAX_CHARS
        ? text
        : `${text}\n[Supercheck live output stopped at 10 MiB; the run continues]\n`,
    );
  };
}
