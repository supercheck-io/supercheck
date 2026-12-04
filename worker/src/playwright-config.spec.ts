import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

describe('Playwright execution configuration', () => {
  const configPath = path.resolve(__dirname, '../playwright.config.js');
  const originalTrace = process.env.PLAYWRIGHT_TRACE;
  const originalVideo = process.env.PLAYWRIGHT_VIDEO;

  afterEach(() => {
    if (originalTrace === undefined) delete process.env.PLAYWRIGHT_TRACE;
    else process.env.PLAYWRIGHT_TRACE = originalTrace;
    if (originalVideo === undefined) delete process.env.PLAYWRIGHT_VIDEO;
    else process.env.PLAYWRIGHT_VIDEO = originalVideo;
  });

  function loadConfig() {
    const output = execFileSync(
      process.execPath,
      [
        '-e',
        `
      const config = require(${JSON.stringify(configPath)});
      const titles = ['plain test', 'test @firefox', 'test @webkit', 'test @mobile'];
      const runs = (project, file) =>
        (!project.testMatch || project.testMatch.test(file)) &&
        (!project.testIgnore || !project.testIgnore.test(file));
      console.log(JSON.stringify({
        use: config.use,
        reporter: config.reporter,
        selected: titles.map(title => config.projects.filter(project =>
          runs(project, 'a.spec.ts') &&
          (!project.grep || project.grep.test(title)) &&
          (!project.grepInvert || !project.grepInvert.test(title))
        ).map(project => project.name)),
        byFile: Object.fromEntries(['a.spec.ts', 'a.agent.spec.ts', '001-a.agent.spec.ts', 'a.agent.spec.tsx', 'agent.spec.ts'].map(file => [
          file, config.projects.filter(project => runs(project, file)).map(project => project.name),
        ])),
        agent: (({ name, retries, timeout, use }) => ({ name, retries, timeout, use }))(config.projects.find(p => p.name === 'agent')),
        retries: config.retries,
        browserProjectsOverrideRetries: config.projects.some(p => p.name !== 'agent' && p.retries !== undefined),
        allDefault: config.projects.every(project => project.default !== false)
      }));
    `,
      ],
      { encoding: 'utf8', env: process.env },
    );
    return JSON.parse(output.trim().split('\n').at(-1)!);
  }

  it('retains successful retries as well as failures', () => {
    delete process.env.PLAYWRIGHT_TRACE;
    delete process.env.PLAYWRIGHT_VIDEO;
    const config = loadConfig();
    expect(config.use.trace).toBe('retain-on-failure-and-retries');
    expect(config.use.video).toBe('retain-on-failure-and-retries');
  });

  it('preserves explicit capture overrides', () => {
    process.env.PLAYWRIGHT_TRACE = 'off';
    process.env.PLAYWRIGHT_VIDEO = 'on';
    const config = loadConfig();
    expect(config.use.trace).toBe('off');
    expect(config.use.video).toBe('on');
  });

  it('writes a blob report for the worker to build into HTML, keeping the JSON reporter', () => {
    const config = loadConfig();
    const names = config.reporter.map(([name]: [string]) => name);
    // Test code runs where the HTML reporter would, so only the worker may produce HTML.
    expect(names).toContain('blob');
    expect(names).not.toContain('html');
    expect(names).toContain('json');
  });

  it('still routes each browser tag to its existing project', () => {
    const config = loadConfig();
    expect(config.selected).toEqual([
      ['chromium'],
      ['firefox'],
      ['safari'],
      ['mobile-safari'],
    ]);
    expect(config.allDefault).toBe(true);
  });

  it('runs agent specs only in the agent project: no retries, no browser, longer timeout', () => {
    const config = loadConfig();
    expect(config.byFile['a.agent.spec.ts']).toEqual(['agent']);
    expect(config.byFile['001-a.agent.spec.ts']).toEqual(['agent']);
    expect(config.agent).toMatchObject({ retries: 0, timeout: 240000 });
    expect(config.agent.use).toBeUndefined();
  });

  it('keeps every other spec out of the agent project and the global retry on the browser projects', () => {
    const config = loadConfig();
    for (const file of ['a.spec.ts', 'a.agent.spec.tsx', 'agent.spec.ts'])
      expect(config.byFile[file]).toEqual([
        'chromium',
        'firefox',
        'safari',
        'mobile-safari',
      ]);
    expect(config.retries).toBeGreaterThan(0);
    expect(config.browserProjectsOverrideRetries).toBe(false);
  });
});
