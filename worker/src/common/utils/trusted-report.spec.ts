import { execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { buildHtmlReportFromBlob } from './trusted-report';

// Runs the worker's real Playwright: a run writes its blob report, the worker rebuilds the HTML.
describe('buildHtmlReportFromBlob', () => {
  const workerRoot = path.resolve(__dirname, '../../..');
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-report-spec-'));
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  function runPlaywright() {
    const testDir = path.join(root, 'tests');
    const out = path.join(root, 'out');
    return fs
      .mkdir(testDir)
      .then(() =>
        fs.writeFile(
          path.join(testDir, 'a.spec.js'),
          "const { test, expect } = require('@playwright/test');\ntest('x', async ({ page }) => { await page.setContent('<h1>hi</h1>'); await expect(page.locator('h1')).toHaveText('hi'); });\n",
        ),
      )
      .then(() => {
        execFileSync(
          process.execPath,
          [
            require.resolve('@playwright/test/cli'),
            'test',
            path.join(testDir, 'a.spec.js'),
            `--config=${path.join(workerRoot, 'playwright.config.js')}`,
          ],
          {
            cwd: workerRoot,
            stdio: 'ignore',
            env: {
              // Not the jest environment: Playwright refuses to run under JEST_WORKER_ID.
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
              PLAYWRIGHT_TEST_DIR: testDir,
              PLAYWRIGHT_OUTPUT_DIR: out,
              PLAYWRIGHT_BLOB_OUTPUT_DIR: path.join(out, 'blob'),
              PLAYWRIGHT_TRACE: 'on',
              NODE_PATH: path.join(workerRoot, 'node_modules'),
            },
          },
        );
        return out;
      });
  }

  it('builds the report from the blob and ignores HTML the run wrote itself', async () => {
    const out = await runPlaywright();
    // What a hostile run could leave behind.
    await fs.mkdir(path.join(out, 'html'), { recursive: true });
    await fs.writeFile(path.join(out, 'html', 'index.html'), 'PLANTED-HTML');
    await fs.writeFile(path.join(out, 'blob', 'index.html'), 'PLANTED-HTML');

    const report = await buildHtmlReportFromBlob(path.join(out, 'blob'));
    expect(report).not.toBeNull();
    try {
      const index = await fs.readFile(
        path.join(report!.dir, 'index.html'),
        'utf8',
      );
      expect(index).not.toContain('PLANTED-HTML');
      expect(index).toContain('Playwright Test Report');
      // Trace viewer and attachments come with the rebuilt report.
      await fs.access(path.join(report!.dir, 'trace', 'index.html'));
      expect(
        (await fs.readdir(path.join(report!.dir, 'data'))).length,
      ).toBeGreaterThan(0);
    } finally {
      await report!.cleanup();
    }
    await expect(fs.access(report!.dir)).rejects.toThrow();
  }, 90_000);

  it('returns null when the run wrote no blob report', async () => {
    await expect(
      buildHtmlReportFromBlob(path.join(root, 'missing')),
    ).resolves.toBeNull();
  });

  it('ignores a blob directory that is a symlink', async () => {
    const real = path.join(root, 'real');
    await fs.mkdir(real);
    await fs.writeFile(path.join(real, 'report.zip'), 'x');
    await fs.symlink(real, path.join(root, 'blob'));
    await expect(
      buildHtmlReportFromBlob(path.join(root, 'blob')),
    ).resolves.toBeNull();
  });

  it('throws on a blob that Playwright cannot merge, leaving nothing to upload', async () => {
    await fs.mkdir(path.join(root, 'blob'));
    await fs.writeFile(path.join(root, 'blob', 'report.zip'), 'not a zip');
    await expect(
      buildHtmlReportFromBlob(path.join(root, 'blob')),
    ).rejects.toThrow();
  }, 60_000);
});
