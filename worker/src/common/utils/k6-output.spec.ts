import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { pruneK6Output } from './k6-output';

describe('pruneK6Output', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'k6-prune-'));
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  const write = async (rel: string) => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), 'x');
  };
  const list = async (d = dir, base = ''): Promise<string[]> => {
    const out: string[] = [];
    for (const e of await fs.readdir(d, { withFileTypes: true }))
      if (e.isDirectory())
        out.push(...(await list(path.join(d, e.name), `${base}${e.name}/`)));
      else out.push(`${base}${e.name}`);
    return out.sort();
  };

  it('keeps the allowlisted files and drops user-written HTML, JS and symlinks', async () => {
    for (const f of [
      'summary.json',
      'metrics.json',
      'console.log',
      'report/index.html',
      'report/report.html',
      'report/summary.json',
      'report/console.log',
      'index.html',
      'evil.html',
      'x.js',
      'report/evil.svg',
      'other/index.html',
    ])
      await write(f);
    await fs.symlink('/etc/passwd', path.join(dir, 'link.html'));

    await pruneK6Output(dir);

    expect(await list()).toEqual([
      'console.log',
      'metrics.json',
      'report/console.log',
      'report/index.html',
      'report/report.html',
      'report/summary.json',
      'summary.json',
    ]);
  });
});
