import { execFileSync, spawnSync } from 'child_process';
import * as net from 'net';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  assertZipWithinLimits,
  buildHtmlReportFromBlob,
  READ_GUARD,
  ReportTooLargeError,
  sandboxedCommand,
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
  async function runPlaywright(testBody = '') {
    const testDir = path.join(root, 'tests');
    const out = path.join(root, 'out');
    await fs.mkdir(testDir);
    await fs.writeFile(
      path.join(testDir, 'a.spec.js'),
      `const { test } = require('@playwright/test');\ntest('x', async () => { ${testBody} await test.info().attach('note.txt', { body: 'hello', contentType: 'text/plain' }); await test.info().attach('trace', { body: 'zip', contentType: 'application/zip' }); });\n`,
    );
    await fs.writeFile(
      path.join(root, 'pw.config.js'),
      `module.exports = { testDir: ${JSON.stringify(testDir)}, reporter: [['blob', { outputDir: ${JSON.stringify(path.join(out, 'blob'))}, fileName: 'report.zip' }]] };\n`,
    );
    try {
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
    } catch {
      // A test that throws exits non-zero but still writes its blob.
    }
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

  it('does not embed worker files a hostile blob names as error locations', async () => {
    const canary = path.join(root, 'secret.txt');
    const out = await runPlaywright(
      `const e = new Error('boom'); e.stack = 'Error: boom\\n    at ${canary}:1:1'; throw e;`,
    );
    // The sandbox could not read the file, so it is created only now, where the worker can.
    await fs.writeFile(canary, 'DATABASE_URL=SENTINEL_CANARY_123\n');
    const report = await buildHtmlReportFromBlob(path.join(out, 'blob'));
    try {
      const index = await fs.readFile(
        path.join(report!.dir, 'index.html'),
        'utf8',
      );
      const base64 =
        /playwrightReportBase64">data:application\/zip;base64,([A-Za-z0-9+/=]+)/.exec(
          index,
        )![1];
      const zip = path.join(root, 'report-data.zip');
      await fs.writeFile(zip, Buffer.from(base64, 'base64'));
      const data = execFileSync('unzip', ['-p', zip], {
        maxBuffer: 1 << 26,
      }).toString();
      expect(data).toContain('boom');
      expect(data).not.toContain('SENTINEL_CANARY_123');
    } finally {
      await report!.cleanup();
    }
  }, 90_000);

  it('skips a symlink the run left in the blob directory', async () => {
    const out = await runPlaywright();
    const canary = path.join(root, 'secret.txt');
    await fs.writeFile(canary, 'SENTINEL_CANARY_123');
    await fs.symlink(canary, path.join(out, 'blob', 'evil.zip'));
    const report = await buildHtmlReportFromBlob(path.join(out, 'blob'));
    try {
      expect(report).not.toBeNull();
      const files = execFileSync(
        'grep',
        ['-rl', 'SENTINEL_CANARY_123', report!.dir],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      )
        .toString()
        .trim().length;
      expect(files).toBe(0);
    } catch (error) {
      // grep exits 1 when nothing matches.
      expect((error as { status?: number }).status).toBe(1);
    } finally {
      await report!.cleanup();
    }
  }, 90_000);

  describe('sandboxed merge child', () => {
    const run = (
      script: string,
      memoryMb?: number,
      addressSpaceMb?: number,
    ) => {
      const [cmd, args] = sandboxedCommand(
        process.execPath,
        ['-e', script],
        memoryMb,
        addressSpaceMb,
      );
      return spawnSync(cmd, args, {
        env: { PATH: process.env.PATH },
        encoding: 'utf8',
        timeout: 30_000,
      });
    };
    const onLinux = process.platform === 'linux' ? it : it.skip;
    const canUnshare =
      process.platform === 'linux' &&
      spawnSync('unshare', ['--user', '--map-root-user', '--net', 'true'])
        .status === 0;

    onLinux(
      'kills only the child when a hostile report exhausts memory',
      () => {
        const alloc = (mb: number) =>
          `Buffer.alloc(${mb} * 1024 * 1024).fill(1); console.log('alloc ok');`;
        // Caps well above any Node's startup floor (about 400 MiB of data), so the hog dies of its allocation.
        const ok = run(alloc(32), 1024, 4096);
        expect([ok.status, ok.stdout.trim()]).toEqual([0, 'alloc ok']);
        const hog = run(alloc(2048), 1024, 4096);
        expect(hog.status).not.toBe(0);
        expect(hog.stdout).not.toContain('alloc ok');
        expect(hog.stderr).toMatch(/allocation failed|out of memory/i);
      },
    );

    (process.platform === 'linux' && !canUnshare ? it : it.skip)(
      'says so on stderr when the network namespace is unavailable',
      () => {
        const [cmd, args] = sandboxedCommand('/bin/true', []);
        expect(spawnSync(cmd, args, { encoding: 'utf8' }).stderr).toContain(
          'merge-sandbox:no-network-namespace',
        );
      },
    );

    it('logs the missing network namespace at most once per process', () => {
      jest.isolateModules(() => {
        // A fresh copy of the module: other tests in this file may already have logged.
        const fresh =
          require('./trusted-report') as typeof import('./trusted-report');
        // The fresh registry holds its own Nest, so spy on that Logger.
        const { Logger: FreshLogger } =
          require('@nestjs/common') as typeof import('@nestjs/common');
        const warn = jest
          .spyOn(FreshLogger.prototype, 'warn')
          .mockImplementation(() => undefined);
        try {
          fresh.noteSandboxFallback('unrelated stderr');
          expect(warn).not.toHaveBeenCalled();
          fresh.noteSandboxFallback('merge-sandbox:no-network-namespace\n');
          fresh.noteSandboxFallback('merge-sandbox:no-network-namespace\n');
          expect(warn).toHaveBeenCalledTimes(1);
          expect(String(warn.mock.calls[0][0])).not.toContain(root);
        } finally {
          warn.mockRestore();
        }
      });
    });

    onLinux('sets both the data and address-space limits', () => {
      const [cmd, args] = sandboxedCommand(
        '/bin/sh',
        ['-c', 'ulimit -d; ulimit -v'],
        100,
        200,
      );
      const out = spawnSync(cmd, args, { encoding: 'utf8' });
      expect(out.stdout.trim().split('\n')).toEqual([
        String(100 * 1024),
        String(200 * 1024),
      ]);
    });

    onLinux('fails closed when the memory limit cannot be set', () => {
      // The limit is already below the requested one and cannot be raised, so `ulimit -d` is refused.
      const [cmd, args] = sandboxedCommand(
        process.execPath,
        ['-e', 'console.log("ran")'],
        2048,
      );
      const result = spawnSync(
        '/bin/sh',
        ['-c', 'ulimit -d 1048576 && exec "$@"', 'outer', cmd, ...args],
        { encoding: 'utf8' },
      );
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain('ran');
      expect(result.stderr).toMatch(/ulimit/);
    });

    it('refuses sockets and name lookups through the guard', async () => {
      await fs.writeFile(path.join(root, 'guard.js'), READ_GUARD);
      const server = net.createServer((socket) => socket.end('hi'));
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const { port } = server.address() as net.AddressInfo;
      try {
        const script = `const net = require('net');
          const c = (() => { try { net.connect(${port}, '127.0.0.1'); return 'connected'; } catch (e) { return e.message; } })();
          let d; try { require('dns').lookup('example.com', () => {}); d = 'lookup'; } catch (e) { d = e.message; }
          console.log(c + '|' + d);`;
        const result = spawnSync(
          process.execPath,
          ['--require', path.join(root, 'guard.js'), '-e', script],
          {
            env: { MERGE_READ_ROOTS: JSON.stringify([root]) },
            encoding: 'utf8',
          },
        );
        expect(result.stdout.trim()).toBe('network blocked|network blocked');
      } finally {
        server.close();
      }
    });

    (canUnshare ? it : it.skip)(
      'gives the child an empty network namespace',
      async () => {
        const server = net.createServer((socket) => socket.end('hi'));
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const { port } = server.address() as net.AddressInfo;
        try {
          const result = run(
            `require('net').connect(${port}, '127.0.0.1').on('connect', () => { console.log('reached'); process.exit(0); }).on('error', () => console.log('unreachable'));`,
          );
          expect(result.stdout.trim()).toBe('unreachable');
        } finally {
          server.close();
        }
      },
    );

    onLinux(
      'cannot read a worker file outside its allowed directory',
      async () => {
        await fs.writeFile(path.join(root, 'guard.js'), READ_GUARD);
        const secret = path.join(root, 'secret.txt');
        await fs.writeFile(secret, 'SENTINEL_CANARY_123');
        const [cmd, args] = sandboxedCommand(process.execPath, [
          '--require',
          path.join(root, 'guard.js'),
          '-e',
          `try { console.log(require('fs').readFileSync(${JSON.stringify(secret)}, 'utf8')); } catch (e) { console.log(e.message); }`,
        ]);
        const allowed = path.join(root, 'allowed');
        await fs.mkdir(allowed);
        const result = spawnSync(cmd, args, {
          env: {
            PATH: process.env.PATH,
            MERGE_READ_ROOTS: JSON.stringify([allowed]),
          },
          encoding: 'utf8',
        });
        expect(result.stdout.trim()).toBe('read blocked');
      },
    );
  });

  describe('read guard', () => {
    // Runs the guard in a child, as the merge does, and reports which reads were refused.
    function probe(allowedDir: string, targets: string[]) {
      const guard = path.join(root, 'guard.js');
      return fs.writeFile(guard, READ_GUARD).then(() => {
        const script = `
          const fs = require('fs');
          const blocked = (fn) => Promise.resolve().then(fn).then(() => false, (e) => e.code === 'ENOENT' && e.message === 'read blocked');
          (async () => {
            const out = {};
            for (const t of JSON.parse(process.argv[1])) {
              out[t] = {
                readFileSync: await blocked(() => fs.readFileSync(t)),
                openSync: await blocked(() => fs.openSync(t, 'r')),
                copyFileSync: await blocked(() => fs.copyFileSync(t, t + '.copy')),
                promisesReadFile: await blocked(() => fs.promises.readFile(t)),
                fsPromisesModule: await blocked(() => require('fs/promises').readFile(t)),
                promisesOpen: await blocked(() => fs.promises.open(t)),
                readFile: await blocked(() => new Promise((res, rej) => fs.readFile(t, (e) => (e ? rej(e) : res())))),
                createReadStream: await blocked(() => { fs.createReadStream(t).on('error', () => {}); }),
              };
            }
            console.log(JSON.stringify(out));
          })();`;
        return JSON.parse(
          execFileSync(
            process.execPath,
            ['--require', guard, '-e', script, JSON.stringify(targets)],
            {
              env: { MERGE_READ_ROOTS: JSON.stringify([allowedDir]) },
            },
          ).toString(),
        ) as Record<string, Record<string, boolean>>;
      });
    }

    it('refuses reads outside the allowed directory, including through a symlink inside it', async () => {
      const allowedDir = path.join(root, 'allowed');
      await fs.mkdir(allowedDir);
      const outside = path.join(root, 'outside.txt');
      await fs.writeFile(outside, 'x');
      await fs.writeFile(path.join(allowedDir, 'ok.txt'), 'x');
      await fs.symlink(outside, path.join(allowedDir, 'link.txt'));
      const result = await probe(allowedDir, [
        outside,
        path.join(allowedDir, 'link.txt'),
        path.join(allowedDir, '..', 'outside.txt'),
        path.join(allowedDir, 'ok.txt'),
      ]);
      for (const [target, apis] of Object.entries(result)) {
        const shouldBlock = !target.endsWith('ok.txt');
        for (const [api, wasBlocked] of Object.entries(apis)) {
          expect([target, api, wasBlocked]).toEqual([target, api, shouldBlock]);
        }
      }
    });
  });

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
    const MiB = 1024 ** 2;
    // Headers only: the reader walks the central directory and never needs entry data.
    const records = (sizes: number[]) =>
      Buffer.concat(
        sizes.map((size, i) => {
          const name = Buffer.from(`resources/f${i}`);
          const record = Buffer.alloc(46 + name.length);
          record.writeUInt32LE(0x02014b50, 0);
          record.writeUInt16LE(8, 10);
          record.writeUInt32LE(size, 24);
          record.writeUInt16LE(name.length, 28);
          name.copy(record, 46);
          return record;
        }),
      );
    const eocd = (count: number, size: number, offset: number) => {
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(count, 8);
      end.writeUInt16LE(count, 10);
      end.writeUInt32LE(size, 12);
      end.writeUInt32LE(offset, 16);
      return end;
    };
    async function plainZip(name: string, sizes: number[]) {
      const directory = records(sizes);
      const file = path.join(root, name);
      await fs.writeFile(
        file,
        Buffer.concat([directory, eocd(sizes.length, directory.length, 0)]),
      );
      return file;
    }

    it('accepts an ordinary archive', async () => {
      await expect(
        assertZipWithinLimits(await plainZip('ok.zip', [10, 2000])),
      ).resolves.toBeUndefined();
    });

    it('rejects an entry over the per-entry cap', async () => {
      await expect(
        assertZipWithinLimits(await plainZip('big.zip', [300 * MiB])),
      ).rejects.toBeInstanceOf(ReportTooLargeError);
    });

    it('rejects a zip whose entries add up past the total cap', async () => {
      await expect(
        assertZipWithinLimits(
          await plainZip('sum.zip', Array(6).fill(100 * MiB)),
        ),
      ).rejects.toThrow('too large');
    });

    it('counts every zip of a report together', async () => {
      const budget = { entries: 0, inflatedBytes: 0 };
      const a = await plainZip('a.zip', Array(3).fill(100 * MiB));
      const b = await plainZip('b.zip', Array(3).fill(100 * MiB));
      await assertZipWithinLimits(a, budget);
      await expect(assertZipWithinLimits(b, budget)).rejects.toThrow(
        'too large',
      );
      await fs.mkdir(path.join(root, 'blob'));
      await fs.copyFile(a, path.join(root, 'blob', 'a.zip'));
      await fs.copyFile(b, path.join(root, 'blob', 'b.zip'));
      await expect(
        buildHtmlReportFromBlob(path.join(root, 'blob')),
      ).rejects.toThrow('too large');
    });

    it('reads the directory Playwright reads when a Zip64 locator hides it behind a decoy', async () => {
      const real = records(Array(6).fill(100 * MiB));
      const decoy = records([1]);
      const zip64End = Buffer.alloc(56);
      zip64End.writeUInt32LE(0x06064b50, 0);
      zip64End.writeBigUInt64LE(44n, 4);
      zip64End.writeUInt16LE(45, 12);
      zip64End.writeUInt16LE(45, 14);
      zip64End.writeBigUInt64LE(6n, 24);
      zip64End.writeBigUInt64LE(6n, 32);
      zip64End.writeBigUInt64LE(BigInt(real.length), 40);
      zip64End.writeBigUInt64LE(0n, 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(BigInt(real.length + decoy.length), 8);
      locator.writeUInt32LE(1, 16);
      const file = path.join(root, 'decoy.zip');
      await fs.writeFile(
        file,
        Buffer.concat([
          real,
          decoy,
          zip64End,
          locator,
          eocd(1, decoy.length, real.length),
        ]),
      );
      await expect(assertZipWithinLimits(file)).rejects.toThrow('too large');
    });

    it('rejects a file that is not a zip', async () => {
      const junk = path.join(root, 'junk.zip');
      await fs.writeFile(junk, 'not a zip');
      await expect(assertZipWithinLimits(junk)).rejects.toThrow();
    });
  });
});
