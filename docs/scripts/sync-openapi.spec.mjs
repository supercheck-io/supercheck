import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';

test('the public API source and published copies intentionally exclude hosted billing endpoints', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  for (const target of ['openapi.json', 'public/openapi/openapi.json', '../app/public/openapi.json', 'public/openapi/openapi.yaml']) {
    const spec = parse(readFileSync(resolve(root, target), 'utf8'));
    assert.ok(Object.keys(spec.paths).length > 0);
    assert.ok(Object.keys(spec.paths).every((path) => !/^\/api\/billing(?:\/|$)/.test(path)), target);
  }
});

test('the installed OpenAPI generator preserves public operation folders without touching source files', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'supercheck-openapi-generation-'));
  try {
    const docsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const root = join(fixture, 'docs');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'public/openapi'), { recursive: true });
    mkdirSync(join(fixture, 'app/public'), { recursive: true });
    symlinkSync(join(docsRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
    for (const script of ['generate-docs.mts', 'sync-openapi.mjs']) {
      copyFileSync(join(docsRoot, 'scripts', script), join(root, 'scripts', script));
    }
    copyFileSync(join(docsRoot, 'openapi.json'), join(root, 'openapi.json'));
    // Pages and a folder that left the spec, and a hand-written folder, which must survive.
    mkdirSync(join(root, 'content/docs/api/alerts'), { recursive: true });
    writeFileSync(join(root, 'content/docs/api/alerts/stale.mdx'), 'stale');
    mkdirSync(join(root, 'content/docs/api/billing'), { recursive: true });
    writeFileSync(join(root, 'content/docs/api/billing/old.mdx'), 'stale');
    mkdirSync(join(root, 'content/docs/api/guides'), { recursive: true });
    writeFileSync(join(root, 'content/docs/api/guides/keep.mdx'), 'keep');
    const result = spawnSync(process.execPath, [
      join(docsRoot, 'node_modules/tsx/dist/cli.mjs'), join(root, 'scripts/generate-docs.mts'),
    ], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    for (const path of ['monitors/listMonitors.mdx', 'cli-tokens/createCliToken.mdx',
      'trigger-keys/createJobApiKey.mdx', 'status-pages/listStatusPages.mdx']) {
      assert.match(readFileSync(join(root, 'content/docs/api', path), 'utf8'), /<OpenAPIPage/);
    }
    assert.equal(readdirSync(join(root, 'content/docs/api')).includes('billing'), false);
    const monitorPages = JSON.parse(readFileSync(join(root, 'content/docs/api/monitors/meta.json'), 'utf8')).pages;
    assert.equal(monitorPages[0], 'listMonitors');
    assert.ok(monitorPages.indexOf('createMonitor') < monitorPages.indexOf('deleteMonitor'));
    assert.equal(existsSync(join(root, 'content/docs/api/alerts/stale.mdx')), false);
    assert.equal(existsSync(join(root, 'content/docs/api/billing')), false);
    assert.equal(readFileSync(join(root, 'content/docs/api/guides/keep.mdx'), 'utf8'), 'keep');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('OpenAPI sync is explicit, compares values independently of key order, and detects drift', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'supercheck-openapi-'));
  try {
    const docsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const root = join(fixture, 'docs');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'public/openapi'), { recursive: true });
    mkdirSync(join(fixture, 'app/public'), { recursive: true });
    symlinkSync(join(docsRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
    const script = join(root, 'scripts/sync-openapi.mjs');
    copyFileSync(join(docsRoot, 'scripts/sync-openapi.mjs'), script);
    const spec = { info: { title: 'Supercheck' }, paths: {} };
    writeFileSync(join(root, 'openapi.json'), JSON.stringify(spec));
    const targets = [join(root, 'public/openapi/openapi.json'), join(fixture, 'app/public/openapi.json'), join(root, 'public/openapi/openapi.yaml')];
    for (const path of targets) writeFileSync(path, 'unchanged');
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(script).href)})`], { encoding: 'utf8' });
    assert.equal(imported.status, 0, imported.stderr);
    assert.ok(targets.every((path) => readFileSync(path, 'utf8') === 'unchanged'));
    for (const path of targets) writeFileSync(path, JSON.stringify({ paths: {}, info: { title: 'Supercheck' } }));
    assert.equal(spawnSync(process.execPath, [script, '--check']).status, 0);
    writeFileSync(targets[0], JSON.stringify({ ...spec, info: { title: 'Different' } }));
    assert.equal(spawnSync(process.execPath, [script, '--check']).status, 1);
    assert.equal(spawnSync(process.execPath, [script]).status, 0);
    for (const path of targets) assert.deepEqual(parse(readFileSync(path, 'utf8')), spec);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('historical location metadata documents every projected field and its nullability', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const spec = JSON.parse(readFileSync(resolve(root, 'openapi.json'), 'utf8'));
  const metadata = spec.components.schemas.LocationDisplayMetadata;
  const fields = ['code', 'name', 'region', 'flag', 'coordinates', 'isEnabled'];
  assert.deepEqual(Object.keys(metadata.properties).sort(), [...fields].sort());
  assert.deepEqual([...metadata.required].sort(), [...fields].sort());
  for (const field of ['region', 'flag', 'coordinates']) {
    const prop = metadata.properties[field];
    const nullable = [].concat(prop.type ?? []).includes('null') || prop.anyOf?.some((s) => s.type === 'null');
    assert.equal(nullable, true, field);
  }
});

test('the OpenAPI source is 3.1 only: no 3.0 nullable keyword', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(/"nullable"\s*:/.test(readFileSync(resolve(root, 'openapi.json'), 'utf8')), false);
});
