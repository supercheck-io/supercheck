import test from 'node:test';
import assert from 'node:assert/strict';
import { ROW_STYLE, comparisons, comparisonRows } from '../src/lib/compare.ts';

test('every comparison row has an icon and area, so none falls back silently', () => {
  for (const c of comparisons) for (const row of comparisonRows(c)) assert.ok(row.name in ROW_STYLE, `${c.slug}: no ROW_STYLE for "${row.name}"`);
});

test('each hero card shows three filled facts', () => {
  for (const c of comparisons) {
    assert.equal(c.glance.length, 3, c.slug);
    for (const g of c.glance) assert.ok(g.label && g.supercheck && g.vendor, `${c.slug}: empty glance fact`);
  }
});
