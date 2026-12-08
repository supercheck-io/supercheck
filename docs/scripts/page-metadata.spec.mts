import test from 'node:test';
import assert from 'node:assert/strict';
import { fitDescription, fitTitle, pageMetadata } from '../src/lib/page-metadata.ts';

test('fitTitle uses the first suffix that keeps the title within 60 characters', () => {
  assert.equal(fitTitle('Jobs', ['Supercheck Docs', 'Supercheck']), 'Jobs | Supercheck Docs');
  const mid = 'Unlink a notification provider from a monitor';
  assert.equal(fitTitle(mid, ['Supercheck Docs', 'Supercheck']), `${mid} | Supercheck`);
  const long = 'Change an incident status, details and affected services and monitors';
  assert.equal(fitTitle(long, ['Supercheck Docs', 'Supercheck']), long);
});

test('fitDescription keeps short text and cuts long text at a word boundary', () => {
  assert.equal(fitDescription('  Short   text. '), 'Short text.');
  const cut = fitDescription('word '.repeat(60));
  assert.ok(cut.length <= 160, `${cut.length}`);
  assert.ok(cut.endsWith('word…'));
  const noSpace = fitDescription('x'.repeat(200));
  assert.equal(noSpace.length, 160);
  assert.ok(noSpace.endsWith('x…'));
});

test('pageMetadata drops the brand suffix only from titles over 60 characters', () => {
  assert.deepEqual(pageMetadata({ title: 'Blog | Supercheck', description: 'd', path: '/blog' }).title, { absolute: 'Blog | Supercheck' });
  const long = 'Run k6 load tests on a schedule and catch performance regressions';
  assert.deepEqual(pageMetadata({ title: `${long} | Supercheck`, description: 'd', path: '/x' }).title, { absolute: long });
});
