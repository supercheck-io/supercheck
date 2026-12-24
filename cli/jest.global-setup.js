import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The CLI keeps its login under the home directory, and several tests spawn the real CLI. An empty home keeps a
 * developer's own login out of the suite, so no test can call a real server with it.
 */
export default function globalSetup() {
  const home = mkdtempSync(join(tmpdir(), 'supercheck-cli-test-'))
  process.env.HOME = home
  process.env.XDG_CONFIG_HOME = process.env.APPDATA = join(home, '.config')
  for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith('SUPERCHECK_')) delete process.env[key]
  process.on('exit', () => rmSync(home, { recursive: true, force: true }))
}
