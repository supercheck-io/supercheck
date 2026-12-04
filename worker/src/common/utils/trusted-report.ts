import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

// Large job reports with many traces take a while to merge.
const MERGE_TIMEOUT_MS = 300_000;

// Upper bounds on what a blob zip may expand to; the merge buffers every entry in memory.
const MAX_ZIP_ENTRIES = 20_000;
const MAX_ZIP_INFLATED_BYTES = 2 * 1024 ** 3;
const MAX_CENTRAL_DIRECTORY_BYTES = 8 * 1024 ** 2;

// A fixed, worker-owned config: the grouped view the HTML report had when the run built it.
const MERGE_CONFIG = `module.exports = {
  testDir: '/tmp',
  reporter: [['html', { outputFolder: process.env.PLAYWRIGHT_HTML_OUTPUT_DIR, open: 'never', mergeFiles: true }]],
};
`;

export interface TrustedReport {
  /** Fresh directory holding the HTML report (index.html, trace viewer, data/). */
  dir: string;
  cleanup: () => Promise<void>;
}

/**
 * Rejects a zip whose central directory declares too many entries or too many inflated bytes,
 * before the merge buffers them. The zip reader checks real entry sizes against these headers.
 * Zip64 archives (over 4 GiB or 65535 entries) are refused outright.
 */
export async function assertZipWithinLimits(file: string): Promise<void> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const tailLength = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, size - tailLength);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0 || eocd + 22 > tailLength)
      throw new Error('Not a zip archive');
    const entries = tail.readUInt16LE(eocd + 10);
    const directorySize = tail.readUInt32LE(eocd + 12);
    const directoryOffset = tail.readUInt32LE(eocd + 16);
    if (
      entries === 0xffff ||
      directorySize === 0xffffffff ||
      directoryOffset === 0xffffffff
    ) {
      throw new Error('Zip64 archive refused');
    }
    if (
      entries > MAX_ZIP_ENTRIES ||
      directorySize > MAX_CENTRAL_DIRECTORY_BYTES
    ) {
      throw new Error('Zip has too many entries');
    }
    const directory = Buffer.alloc(directorySize);
    await handle.read(directory, 0, directorySize, directoryOffset);
    let inflated = 0;
    for (let at = 0, seen = 0; seen < entries; seen += 1) {
      if (
        at + 46 > directory.length ||
        directory.readUInt32LE(at) !== 0x02014b50
      ) {
        throw new Error('Corrupt zip directory');
      }
      inflated += directory.readUInt32LE(at + 24);
      if (inflated > MAX_ZIP_INFLATED_BYTES)
        throw new Error('Zip inflates past the limit');
      at +=
        46 +
        directory.readUInt16LE(at + 28) +
        directory.readUInt16LE(at + 30) +
        directory.readUInt16LE(at + 32);
    }
  } finally {
    await handle.close();
  }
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
    for (const name of entries.filter((entry) => entry.endsWith('.zip'))) {
      const source = path.join(blobDir, name);
      if (!(await fs.lstat(source)).isFile()) continue;
      await assertZipWithinLimits(source);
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
    await promisify(execFile)(
      process.execPath,
      [
        require.resolve('@playwright/test/cli'),
        'merge-reports',
        '--config',
        configPath,
        inputDir,
      ],
      {
        cwd: workDir,
        // Nothing from the worker's environment (database, queue or storage credentials).
        env: {
          PATH: process.env.PATH,
          HOME: workDir,
          PLAYWRIGHT_HTML_OUTPUT_DIR: outDir,
          PLAYWRIGHT_HTML_OPEN: 'never',
        },
        timeout: MERGE_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
    );
    await fs.access(path.join(outDir, 'index.html'));
    return { dir: outDir, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
