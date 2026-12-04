import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

// Large job reports with many traces take a while to merge.
const MERGE_TIMEOUT_MS = 300_000;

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
