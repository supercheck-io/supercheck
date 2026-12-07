import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { changelogVersions, releasedChangelog } from '../src/lib/changelog.ts';

const sample = `# Changelog

Intro with [CLI notes](cli/CHANGELOG.md).

## [Unreleased]

### Added

- **Two-factor authentication.** Not shipped.

## [1.7.0] - 2026-12-05

See [the guide](docs/content/docs/app.mdx), [site](https://supercheck.io) and [anchor](#x).

## [1.6.0] - 2026-11-05

- Older.

[Unreleased]: https://github.com/supercheck-io/supercheck/compare/v1.7.0...HEAD
`;

test('drops the title, intro and Unreleased section', () => {
  const out = releasedChangelog(sample);
  assert.ok(out.startsWith('## 1.7.0 - 2026-12-05'));
  assert.ok(!out.includes('Two-factor'));
  assert.ok(!out.includes('Intro with'));
  assert.ok(out.includes('## 1.6.0 - 2026-11-05'));
  assert.ok(!/^## \[/m.test(out), 'version headings are not links');
});

test('rewrites repository-relative links and keeps absolute and anchor links', () => {
  const out = releasedChangelog(sample);
  assert.ok(out.includes('](https://github.com/supercheck-io/supercheck/blob/main/docs/content/docs/app.mdx)'));
  assert.ok(out.includes('](https://supercheck.io)'));
  assert.ok(out.includes('](#x)'));
});

test('lists versions with their dates', () => {
  assert.deepEqual(changelogVersions(releasedChangelog(sample)), [
    { version: '1.7.0', date: '2026-12-05' },
    { version: '1.6.0', date: '2026-11-05' },
  ]);
});

test('the real changelog has released versions and no Unreleased entries', () => {
  const out = releasedChangelog(readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8'));
  assert.ok(changelogVersions(out).length > 0);
  assert.ok(!/^## \[Unreleased\]/m.test(out));
});
