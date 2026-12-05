import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { Logger } from '@nestjs/common';

// Large job reports with many traces take a while to merge.
const MERGE_TIMEOUT_MS = 300_000;

// Hard OS caps on the merge child, so a hostile report kills only the child, never the worker.
// The worker container has 3 GiB (compose and the Kubernetes worker spec); the caps leave it at
// least 1.5 GiB. The Kubernetes worker pod runs under gVisor, which enforces only RLIMIT_AS
// (`ulimit -v`) on mmap, not RLIMIT_DATA, so both are set: DATA binds on a plain Linux kernel
// (docker compose), AS binds under gVisor. Measured on the worker image (Node 26) and Node 24
// merging blobs at the zip caps below (peak VmData / VmSize): 512 MiB of attachments about
// 1.0 GiB / 2.1 GiB, so DATA has 50% and AS about 20% headroom; real reports are tens of MiB.
export const MERGE_MEMORY_LIMIT_MB = 1536;
export const MERGE_ADDRESS_SPACE_LIMIT_MB = 2560;

// Upper bounds on what the blob zips may expand to; the merge buffers each entry in memory
// (ZipFile.read peaks near twice the entry size) and the merge child's memory caps are sized to them.
// Real reports are far smaller: a trace zip is typically a few MiB to tens of MiB.
const MAX_ZIP_ENTRIES = 20_000;
const MAX_ENTRY_INFLATED_BYTES = 128 * 1024 ** 2;
// Across every zip of one report.
const MAX_TOTAL_INFLATED_BYTES = 512 * 1024 ** 2;

// The slice of Playwright's bundled zip reader used here (it ships no types).
interface ZipReader {
  on(event: 'error', fn: (error: Error) => void): void;
  on(event: 'end', fn: () => void): void;
  on(event: 'entry', fn: (entry) => void): void;
  readEntry(): void;
  close(): void;
}
interface ZipOpener {
  open(
    file: string,
    options: { lazyEntries: boolean; autoClose: boolean },
    callback: (error: Error | null, zip: ZipReader) => void,
  ): void;
}

/** A blob exceeded the zip caps; the message is fixed text, safe to show the user. */
export class ReportTooLargeError extends Error {
  constructor() {
    super('Report zip is too large to merge');
    this.name = 'ReportTooLargeError';
  }
}

export interface ZipBudget {
  entries: number;
  inflatedBytes: number;
}

// A fixed, worker-owned config: the grouped view the HTML report had when the run built it.
const MERGE_CONFIG = `module.exports = {
  testDir: '/tmp',
  reporter: [['html', { outputFolder: process.env.PLAYWRIGHT_HTML_OUTPUT_DIR, open: 'never', mergeFiles: true, noSnippets: true }]],
};
`;

// The HTML reporter reads source files named by the blob (error code frames read error.location.file,
// an absolute path the test author controls) and embeds them in the report. Run in the worker, that
// would read worker files (credentials, service-account token). This preload, loaded in the merge
// child only, makes fs.readFileSync fail for any path outside the merge's own directory and the
// installed packages. Security boundary: keep it in step with the reporter's reads.
export const READ_GUARD = `const fs = require('fs');
const path = require('path');
const real = fs.realpathSync.native;
const inside = (target, root) => target === root || target.startsWith(root + path.sep);
const roots = JSON.parse(process.env.MERGE_READ_ROOTS).flatMap((root) => [root, real(root)]);
const denied = () => Object.assign(new Error('read blocked'), { code: 'ENOENT' });
// Resolves symlinks first, so a link inside an allowed directory that points outside is refused.
const allowed = (target) => {
  if (typeof target === 'number' || !(typeof target === 'string' || Buffer.isBuffer(target) || target instanceof URL)) return true;
  const resolved = path.resolve(target instanceof URL ? target.pathname : String(target));
  let canonical = resolved;
  try { canonical = real(resolved); } catch {}
  return roots.some((root) => inside(resolved, root)) && roots.some((root) => inside(canonical, root));
};
const guardSync = (fn) => function (path, ...rest) {
  if (!allowed(path)) throw denied();
  return fn.call(this, path, ...rest);
};
const guardCallback = (fn) => function (path, ...rest) {
  if (allowed(path)) return fn.call(this, path, ...rest);
  const callback = rest.find((arg) => typeof arg === 'function');
  if (callback) return process.nextTick(callback, denied());
  throw denied();
};
const guardPromise = (fn) => function (path, ...rest) {
  return allowed(path) ? fn.call(this, path, ...rest) : Promise.reject(denied());
};
// The merge needs no network: refuse sockets, datagrams and dns.lookup. Defence in depth only; the
// kernel namespace is the boundary, and code running in the child could reach DNS another way.
const refused = () => { throw Object.assign(new Error('network blocked'), { code: 'EACCES' }); };
require('net').Socket.prototype.connect = refused;
require('dgram').createSocket = refused;
require('dns').lookup = refused;
for (const name of ['readFileSync', 'openSync', 'copyFileSync', 'createReadStream', 'cpSync']) fs[name] = guardSync(fs[name]);
for (const name of ['readFile', 'open', 'copyFile', 'cp']) fs[name] = guardCallback(fs[name]);
for (const name of ['readFile', 'open', 'copyFile', 'cp']) fs.promises[name] = guardPromise(fs.promises[name]);
`;

// Runs the merge behind the OS limits: `ulimit -d` and `-v` fail closed if they cannot be set, and `unshare` gives the child an empty network namespace through an unprivileged user
// namespace. Where the host forbids user namespaces (seccomp, gVisor) it runs without, relying on the
// network refusals in READ_GUARD. shortcut: no mount namespace, so the file view is still the guard's.
const NO_NETNS_MARKER = 'merge-sandbox:no-network-namespace';
const SANDBOX_SH = `ulimit -d "$1" || exit 1; ulimit -v "$2" || exit 1; shift 2
NS="unshare --user --map-root-user --net"
if $NS true 2>/dev/null; then exec $NS "$@"; fi
echo ${NO_NETNS_MARKER} >&2
exec "$@"`;

export function sandboxedCommand(
  command: string,
  args: string[],
  memoryLimitMb = MERGE_MEMORY_LIMIT_MB,
  addressSpaceMb = MERGE_ADDRESS_SPACE_LIMIT_MB,
): [string, string[]] {
  // macOS (local development only) rejects the limit; the worker image is Linux.
  if (process.platform !== 'linux') return [command, args];
  return [
    '/bin/sh',
    [
      '-c',
      SANDBOX_SH,
      'sandbox',
      String(memoryLimitMb * 1024),
      String(addressSpaceMb * 1024),
      command,
      ...args,
    ],
  ];
}

const logger = new Logger('TrustedReport');
let warnedNoNetns = false;
// Logs once per process, with no path or report detail, that the child runs without the network namespace.
export function noteSandboxFallback(stderr: unknown): void {
  if (warnedNoNetns || typeof stderr !== 'string') return;
  if (!stderr.includes(NO_NETNS_MARKER)) return;
  warnedNoNetns = true;
  logger.warn(
    'Report merge network namespace unavailable on this host; relying on the in-process network guard',
  );
}

export interface TrustedReport {
  /** Fresh directory holding the HTML report (index.html, trace viewer, data/). */
  dir: string;
  cleanup: () => Promise<void>;
}

/**
 * Rejects a zip that declares too many entries or too many inflated bytes, before the merge buffers them.
 * It reads the entries with the same zip reader Playwright's merge uses, so both see the same directory
 * (a hand-written parser can be shown a decoy directory behind a Zip64 locator). The reader checks real
 * entry sizes against the declared ones. `budget` carries the running totals across all zips of a report.
 */
export async function assertZipWithinLimits(
  file: string,
  budget: ZipBudget = { entries: 0, inflatedBytes: 0 },
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { yauzl } = require('playwright-core/lib/utilsBundle') as {
    yauzl: ZipOpener;
  };
  await new Promise<void>((resolve, reject) => {
    yauzl.open(
      file,
      { lazyEntries: true, autoClose: true },
      (openError, zip) => {
        if (openError) return reject(openError);
        zip.on('error', reject);
        zip.on('end', () => resolve());
        zip.on('entry', (entry: { uncompressedSize: number }) => {
          budget.entries += 1;
          budget.inflatedBytes += entry.uncompressedSize;
          if (
            budget.entries > MAX_ZIP_ENTRIES ||
            entry.uncompressedSize > MAX_ENTRY_INFLATED_BYTES ||
            budget.inflatedBytes > MAX_TOTAL_INFLATED_BYTES
          ) {
            zip.close();
            return reject(new ReportTooLargeError());
          }
          zip.readEntry();
        });
        zip.readEntry();
      },
    );
  });
}

/**
 * Builds the HTML report outside the test container, with this worker's own Playwright.
 * Test code only supplies the blob report (report data and attachments), so every script in the
 * served report and trace viewer comes from the worker's Playwright, never from the container.
 * Returns null when the run wrote no blob report; throws when the merge fails, so the caller
 * never falls back to anything the container wrote.
 */
export async function buildHtmlReportFromBlob(
  blobDir: string,
): Promise<TrustedReport | null> {
  // A symlinked blob directory would point the build at files outside the run.
  const isRealDir = await fs
    .lstat(blobDir)
    .then((stat) => stat.isDirectory())
    .catch(() => false);
  const entries = isRealDir ? await fs.readdir(blobDir) : [];
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-report-'));
  const cleanup = () => fs.rm(workDir, { recursive: true, force: true });
  try {
    // Copy regular zip files only (no symlinks); the merge extracts next to its input.
    const inputDir = path.join(workDir, 'blob');
    await fs.mkdir(inputDir);
    let copied = 0;
    const budget: ZipBudget = { entries: 0, inflatedBytes: 0 };
    for (const name of entries.filter((entry) => entry.endsWith('.zip'))) {
      const source = path.join(blobDir, name);
      if (!(await fs.lstat(source)).isFile()) continue;
      await assertZipWithinLimits(source, budget);
      await fs.copyFile(source, path.join(inputDir, path.basename(name)));
      copied += 1;
    }
    if (copied === 0) {
      await cleanup();
      return null;
    }

    const configPath = path.join(workDir, 'merge.config.js');
    await fs.writeFile(configPath, MERGE_CONFIG);
    const outDir = path.join(workDir, 'html');
    const guardPath = path.join(workDir, 'read-guard.js');
    await fs.writeFile(guardPath, READ_GUARD);
    // node_modules holding the worker's Playwright (hoisted or not).
    const packagesDir = path.resolve(
      require.resolve('@playwright/test/package.json'),
      '..',
      '..',
      '..',
    );
    const { stderr } = await promisify(execFile)(
      ...sandboxedCommand(process.execPath, [
        // Caps the child's heap below the worker's memory limit: a hostile entry kills only the child.
        '--max-old-space-size=1536',
        '--require',
        guardPath,
        require.resolve('@playwright/test/cli'),
        'merge-reports',
        '--config',
        configPath,
        inputDir,
      ]),
      {
        cwd: workDir,
        // Nothing from the worker's environment (database, queue or storage credentials).
        env: {
          PATH: process.env.PATH,
          HOME: workDir,
          PLAYWRIGHT_HTML_OUTPUT_DIR: outDir,
          PLAYWRIGHT_HTML_OPEN: 'never',
          MERGE_READ_ROOTS: JSON.stringify([
            workDir,
            await fs.realpath(workDir),
            packagesDir,
          ]),
        },
        timeout: MERGE_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
    );
    noteSandboxFallback(stderr);
    await fs.access(path.join(outDir, 'index.html'));
    return { dir: outDir, cleanup };
  } catch (error) {
    noteSandboxFallback((error as { stderr?: unknown }).stderr);
    await cleanup();
    throw error;
  }
}
