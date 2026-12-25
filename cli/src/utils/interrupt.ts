import { logger } from './logger.js'

/** `npx` and `npm run` pass a Ctrl+C on to the CLI, which already got it from the terminal: twice for one press. */
const SAME_PRESS_MS = 500

let writing = false
let pending: { exit: () => void; since: number } | undefined

/** Runs `exit` now, or when the write in progress is finished. A second signal does not wait. */
export function exitAfterWrite(exit: () => void): void {
  if (!writing) exit()
  else if (!pending) {
    pending = { exit, since: Date.now() }
    logger.warn('Finishing the change in progress, then stopping. Press Ctrl+C again to stop at once.')
  } else if (Date.now() - pending.since > SAME_PRESS_MS) exit()
}

/** Lets `write` send its request and save the answer before a Ctrl+C or SIGTERM takes effect. */
export async function finishWrite<T>(write: () => Promise<T>): Promise<T> {
  writing = true
  try { return await write() } finally {
    // An immediate process.exit would discard a buffered one-time ping URL.
    if (pending) await new Promise<void>((resolve) => process.stdout.write('', () => resolve()))
    writing = false
    const exit = pending?.exit
    pending = undefined
    exit?.()
  }
}
