import test from 'node:test';
import assert from 'node:assert/strict';
import { ROW_STYLE, comparisons, comparisonRows } from '../src/lib/compare.ts';

test('every comparison row has an icon and area, so none falls back silently', () => {
  for (const c of comparisons) for (const row of comparisonRows(c)) assert.ok(row.name in ROW_STYLE, `${c.slug}: no ROW_STYLE for "${row.name}"`);
});

test('every comparison has a dated pricing source, and one outside the pricing table covers every shared capability row', async () => {
  const { CAPABILITY_ROWS } = await import('../src/lib/pricing-data.ts');
  const { vendorPricing } = await import('../src/lib/compare.ts');
  for (const c of comparisons) {
    assert.ok(vendorPricing(c).asOf, `${c.slug}: no as-of date`);
    if (c.vendorKey) continue;
    const names = new Set(c.rows.map((row) => row.name));
    for (const row of CAPABILITY_ROWS) assert.ok(names.has(row.name), `${c.slug}: missing row "${row.name}"`);
  }
});
