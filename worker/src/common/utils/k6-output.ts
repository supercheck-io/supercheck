import * as fs from 'fs/promises';
import * as path from 'path';

/** The only files a k6 run uploads; the app reads nothing else from the output. */
const K6_OUTPUT_ALLOWLIST = new Set([
  'summary.json',
  'metrics.json',
  'console.log',
  'report/index.html',
  'report/report.html',
  'report/summary.json',
  'report/console.log',
]);

/**
 * A k6 script can write any file under its output directory (handleSummary), so remove
 * everything that is not on the allowlist before upload. Files that remain are still treated
 * as untrusted by the app, which serves k6 HTML in an opaque origin.
 */
export async function pruneK6Output(root: string, dir = root): Promise<void> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      if (rel === 'report') await pruneK6Output(root, full);
      else await fs.rm(full, { recursive: true, force: true });
    } else if (!(entry.isFile() && K6_OUTPUT_ALLOWLIST.has(rel))) {
      await fs.rm(full, { force: true });
    }
  }
}
