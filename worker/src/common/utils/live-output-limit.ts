/** About as much as the stored console keeps. */
export const LIVE_OUTPUT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Wraps the publisher of one run's live console. That output goes through the shared Redis and is not waited for,
 * so a script that never stops printing would otherwise pile up in the worker's memory.
 * shortcut: the notice is sent once, so someone who opens the run later sees an empty live console until it ends;
 * repeat it if that turns out to matter.
 */
export function limitLiveOutput(
  publish: (text: string) => Promise<void>,
): (text: string) => Promise<void> {
  let sent = 0;
  return async (text) => {
    if (sent >= LIVE_OUTPUT_MAX_BYTES) return;
    sent += Buffer.byteLength(text);
    await publish(
      sent < LIVE_OUTPUT_MAX_BYTES
        ? text
        : `${text}\n[Supercheck live output stopped at 10 MiB; the run continues]\n`,
    );
  };
}
