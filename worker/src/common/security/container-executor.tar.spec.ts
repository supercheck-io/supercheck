import { execFileSync } from 'child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
  linkSync,
} from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { ContainerExecutorService } from './container-executor.service';

// Real archives through the real tar package: the main spec mocks fs/promises.
describe('ContainerExecutorService artifact archives', () => {
  let work: string;
  const service = Object.create(ContainerExecutorService.prototype) as {
    extractPodArtifacts: (
      pod: string,
      src: string,
      dest: string,
      root: string,
    ) => Promise<void>;
    capturePodTarStream: (pod: string, src: string) => Promise<Buffer>;
    isPathWithinBase: (candidate: string, base: string) => boolean;
    logger: { debug: () => void };
  };
  service.logger = { debug: () => undefined };

  const archiveOf = (dir: string, ...entries: string[]) =>
    execFileSync('tar', ['cf', '-', '-C', dir, ...entries]);

  const extract = (archive: Buffer, dest: string) => {
    service.capturePodTarStream = async () => archive;
    return service.extractPodArtifacts(
      'pod',
      '/workspace/out',
      dest,
      '/workspace',
    );
  };

  beforeEach(() => {
    work = mkdtempSync(path.join(tmpdir(), 'sc-tar-'));
    mkdirSync(path.join(work, 'src', 'report'), { recursive: true });
    writeFileSync(path.join(work, 'src', 'report', 'index.html'), '<p>ok</p>');
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  describe('when the connection to the pod fails', () => {
    // One exec per call: each step writes what arrived, then the connection closes with or without an exit status.
    const extractOver = async (
      steps: Array<{ data?: Buffer; end: string }>,
    ) => {
      const calls: number[] = [];
      const socketService = Object.assign(
        Object.create(ContainerExecutorService.prototype),
        {
          logger: { debug: () => undefined },
          artifactSocketTimeoutMs: 5000,
          sleep: async () => undefined,
          execClient: {
            exec: async (...args: unknown[]) => {
              const step = steps[Math.min(calls.length, steps.length - 1)];
              calls.push(1);
              if (step.end === '503')
                throw new Error('Unexpected server response: 503');
              if (step.end === '403')
                throw new Error('Unexpected server response: 403');
              const stdout = args[4] as { write: (data: Buffer) => void };
              if (step.data) stdout.write(step.data);
              if (step.end === 'tls')
                // The Kubernetes client rejects with a WebSocket event that wraps the error.
                throw {
                  type: 'error',
                  message: 'Client network socket disconnected',
                  error: Object.assign(
                    new Error('Client network socket disconnected'),
                    { code: 'ECONNRESET' },
                  ),
                } as unknown as Error;
              const onExit = args[8] as ((status: unknown) => void) | undefined;
              if (step.end === 'finished') onExit?.({ status: 'Success' });
              if (step.end === 'internal error')
                onExit?.({ status: 'Failure', reason: 'InternalError' });
              return {
                readyState: 3,
                on: () => undefined,
                close: () => undefined,
              };
            },
          },
        },
      ) as typeof service;
      const dest = path.join(work, 'dest');
      const done = socketService
        .extractPodArtifacts('pod', '/workspace/out', dest, '/workspace')
        .then(
          () => null,
          (error: { message: string }) => error.message,
        );
      return {
        error: await done,
        calls: calls.length,
        saved: existsSync(path.join(dest, 'report', 'index.html')),
      };
    };
    const whole = () => archiveOf(path.join(work, 'src'), 'report');

    it.each([
      ['is refused with a server error', () => ({ end: '503' })],
      ['ends before the first byte', () => ({ end: 'cut' })],
      [
        'ends in the middle',
        () => ({ data: whole().subarray(0, 700), end: 'cut' }),
      ],
      ['drops while it is set up', () => ({ end: 'tls' })],
      ['fails inside the cluster', () => ({ end: 'internal error' })],
      [
        'fails inside the cluster in the middle',
        () => ({ data: whole().subarray(0, 700), end: 'internal error' }),
      ],
    ])('downloads again when it %s', async (_, first) => {
      expect(
        await extractOver([first(), { data: whole(), end: 'finished' }]),
      ).toEqual({ error: null, calls: 2, saved: true });
    });

    it('does not repeat a refusal that will not change', async () => {
      expect(await extractOver([{ end: '403' }])).toMatchObject({
        error: 'Unexpected server response: 403',
        calls: 1,
      });
    });

    it('fails the download when the connection never lasts', async () => {
      const result = await extractOver([{ end: 'cut' }]);
      expect(result.error).toContain('before its artifacts were complete');
      expect(result.calls).toBe(8);
    });

    it('takes a finished empty answer as no artifacts', async () => {
      expect(await extractOver([{ end: 'finished' }])).toEqual({
        error: null,
        calls: 1,
        saved: false,
      });
    });
  });

  it('extracts regular files and directories', async () => {
    const dest = path.join(work, 'dest');
    await extract(archiveOf(path.join(work, 'src'), 'report'), dest);
    expect(readFileSync(path.join(dest, 'report', 'index.html'), 'utf8')).toBe(
      '<p>ok</p>',
    );
  });

  it('rejects an archive with a symbolic link and writes nothing', async () => {
    symlinkSync('/etc/passwd', path.join(work, 'src', 'report', 'leak'));
    const dest = path.join(work, 'dest');
    await expect(
      extract(archiveOf(path.join(work, 'src'), 'report'), dest),
    ).rejects.toThrow('Unsupported artifact entry type: SymbolicLink');
    expect(existsSync(path.join(dest, 'report'))).toBe(false);
  });

  it('rejects an entry that climbs out of the destination', async () => {
    const dest = path.join(work, 'dest');
    // -P keeps the ".." that tar would otherwise strip.
    const archive = execFileSync('tar', [
      'cPf',
      '-',
      '-C',
      path.join(work, 'src', 'report'),
      '../report/index.html',
    ]);
    await expect(extract(archive, dest)).rejects.toThrow(
      'Unsafe path in artifact archive',
    );
  });

  it('rejects a hard link, which tar 8 would otherwise extract', async () => {
    linkSync(
      path.join(work, 'src', 'report', 'index.html'),
      path.join(work, 'src', 'report', 'hl'),
    );
    await expect(
      extract(
        archiveOf(path.join(work, 'src'), 'report'),
        path.join(work, 'dest'),
      ),
    ).rejects.toThrow('Unsupported artifact entry type: Link');
  });

  it('rejects a truncated archive before writing anything', async () => {
    const dest = path.join(work, 'dest');
    const body = 'x'.repeat(4000);
    writeFileSync(path.join(work, 'src', 'report', 'big.txt'), body);
    const archive = archiveOf(path.join(work, 'src'), 'report');
    // Cut inside big.txt's contents, which is a truncation with any tar implementation.
    const cut = archive.indexOf(body.slice(0, 64)) + 1000;
    expect(cut).toBeGreaterThan(1000);
    await expect(extract(archive.subarray(0, cut), dest)).rejects.toThrow();
    expect(existsSync(path.join(dest, 'report'))).toBe(false);
  });

  it('rejects a gzip stream', async () => {
    const gz = execFileSync('gzip', ['-c'], {
      input: archiveOf(path.join(work, 'src'), 'report'),
    });
    await expect(extract(gz, path.join(work, 'dest'))).rejects.toThrow(
      'Compressed artifact archives are not accepted',
    );
  });

  it('ignores an empty archive', async () => {
    await expect(
      extract(Buffer.alloc(0), path.join(work, 'dest')),
    ).resolves.toBeUndefined();
  });
});
