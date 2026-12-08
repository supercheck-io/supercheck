import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { changelogReleases, releasedChangelog } from '../src/lib/changelog.ts';

const sample = `# Changelog

Intro with [CLI notes](cli/CHANGELOG.md).

## [Unreleased]

### Added

- **Two-factor authentication.** Not shipped.

## [1.7.0] - 2026-12-05

See [the guide](docs/content/docs/app.mdx), [site](https://supercheck.io) and [anchor](#x).

### Upgrade notes

- **Order.** Upgrade the app first.

### Added

- **One.** First.
- **Two.** Second.

## [1.6.0] - 2026-11-05

- Older.

### Fixed

- Bug.

[Unreleased]: https://github.com/supercheck-io/supercheck/compare/v1.7.0...HEAD
[1.7.0]: https://github.com/supercheck-io/supercheck/compare/v1.6.0...v1.7.0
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

test('splits releases into intro and counted sections with stable anchors', () => {
  const [latest, older, ...rest] = changelogReleases(releasedChangelog(sample));
  assert.equal(rest.length, 0);
  assert.equal(latest.version, '1.7.0');
  assert.equal(latest.date, '2026-12-05');
  assert.equal(latest.anchor, '170---2026-12-05');
  assert.ok(latest.intro.startsWith('See [the guide]'));
  assert.deepEqual(
    latest.sections.map(({ title, anchor, count }) => [title, anchor, count]),
    [['Upgrade notes', 'upgrade-notes', 1], ['Added', 'added', 2]],
  );
  assert.equal(latest.sections[1].markdown, '- **One.** First.\n- **Two.** Second.');
  assert.equal(older.version, '1.6.0');
  assert.equal(older.intro, '- Older.');
  assert.deepEqual(older.sections, [{ title: 'Fixed', anchor: 'fixed', markdown: '- Bug.', count: 1 }], 'reference definitions are dropped');
});

test('the real changelog has released versions and no Unreleased entries', () => {
  const out = releasedChangelog(readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8'));
  const releases = changelogReleases(out);
  assert.ok(releases.length > 0);
  for (const release of releases) {
    assert.ok(release.date, `${release.version} has a date`);
    assert.ok(release.sections.length > 0, `${release.version} has sections`);
  }
  assert.ok(!/^## \[Unreleased\]/m.test(out));
});

test('repeated section titles get numbered ids in page order, like the old heading slugs', () => {
  const ids = changelogReleases(releasedChangelog(readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8')))
    .flatMap((r) => r.sections.map((s) => s.anchor));
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  assert.ok(ids.includes('added') && ids.includes('added-1'));
});
