import { execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  assertZipWithinLimits,
  buildHtmlReportFromBlob,
} from './trusted-report';

// Runs the worker's real Playwright: a run writes its blob report, the worker rebuilds the HTML.
describe('buildHtmlReportFromBlob', () => {
  const workerRoot = path.resolve(__dirname, '../../..');
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-report-spec-'));
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  // A browserless run with a minimal config (blob reporter only), so it needs nothing from the
  // container image: no browsers, projects or worker config.
  async function runPlaywright() {
    const testDir = path.join(root, 'tests');
    const out = path.join(root, 'out');
    await fs.mkdir(testDir);
    await fs.writeFile(
      path.join(testDir, 'a.spec.js'),
      "const { test } = require('@playwright/test');\ntest('x', async () => { await test.info().attach('note.txt', { body: 'hello', contentType: 'text/plain' }); await test.info().attach('trace', { body: 'zip', contentType: 'application/zip' }); });\n",
    );
    await fs.writeFile(
      path.join(root, 'pw.config.js'),
      `module.exports = { testDir: ${JSON.stringify(testDir)}, reporter: [['blob', { outputDir: ${JSON.stringify(path.join(out, 'blob'))}, fileName: 'report.zip' }]] };\n`,
    );
    execFileSync(
      process.execPath,
      [
        require.resolve('@playwright/test/cli'),
        'test',
        `--config=${path.join(root, 'pw.config.js')}`,
      ],
      {
        cwd: root,
        stdio: 'ignore',
        env: {
          // Not the jest environment: Playwright refuses to run under JEST_WORKER_ID.
          PATH: process.env.PATH,
          HOME: root,
          NODE_PATH: path.join(workerRoot, 'node_modules'),
        },
      },
    );
    return out;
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
      // The trace viewer and attachments come with the rebuilt report.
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

  describe('assertZipWithinLimits', () => {
    // Only the central directory and its end record matter, so the entries have no local data.
    async function zipDeclaring(sizes: number[], entryCount = sizes.length) {
      const records = sizes.map((size) => {
        const record = Buffer.alloc(46);
        record.writeUInt32LE(0x02014b50, 0);
        record.writeUInt32LE(size, 24);
        return record;
      });
      const directory = Buffer.concat(records);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(entryCount, 10);
      end.writeUInt32LE(directory.length, 12);
      end.writeUInt32LE(0, 16);
      const file = path.join(root, 'declared.zip');
      await fs.writeFile(file, Buffer.concat([directory, end]));
      return file;
    }

    it('accepts an ordinary archive', async () => {
      await expect(
        assertZipWithinLimits(await zipDeclaring([10, 2000])),
      ).resolves.toBeUndefined();
    });

    it('rejects an archive that declares more than 2 GiB inflated', async () => {
      const gib = 1024 ** 3;
      await expect(
        assertZipWithinLimits(await zipDeclaring([gib, gib, 1])),
      ).rejects.toThrow('limit');
    });

    it('rejects a Zip64 archive and a file that is not a zip', async () => {
      await expect(
        assertZipWithinLimits(await zipDeclaring([1], 0xffff)),
      ).rejects.toThrow('Zip64');
      const junk = path.join(root, 'junk.zip');
      await fs.writeFile(junk, 'not a zip');
      await expect(assertZipWithinLimits(junk)).rejects.toThrow('Not a zip');
    });
  });
});
