import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// The marketing pricing page must derive plan numbers from the shared catalog
// so it cannot drift from what the app enforces and bills.
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const catalog = JSON.parse(read('../../app/src/lib/billing/plan-catalog.json'));
const sources = {
  'pricing/page.tsx': read('../src/app/pricing/page.tsx'),
  'vendor-comparison.tsx': read('../src/components/pricing/vendor-comparison.tsx'),
  'pricing-estimate.ts': read('../src/lib/pricing-estimate.ts'),
  'pricing-data.ts': read('../src/lib/pricing-data.ts'),
};
const pricingCopy = read('../../app/src/lib/billing/pricing-copy.ts');
const paidPlans = ['plus', 'pro'];
const freeLimitKeys = [
  'maxMonitors',
  'minCheckIntervalMinutes',
  'maxStatusPages',
  'maxStatusPageSubscribers',
  'maxTeamMembers',
  'maxProjects',
  'dataRetentionDays',
  'aggregatedDataRetentionDays',
];

test('paid plan prices are not hardcoded', () => {
  for (const id of paidPlans) {
    const price = `$${catalog[id].monthlyPriceCents / 100}`;
    for (const [name, source] of Object.entries(sources)) {
      assert.ok(!source.includes(price), `${name} hardcodes the ${id} price ${price}`);
    }
  }
});

test('large plan allowances are not hardcoded', () => {
  for (const id of paidPlans) {
    for (const [key, value] of Object.entries(catalog[id].limits)) {
      const number = Number(value);
      if (!Number.isFinite(number) || number < 1000) continue;
      const formatted = number.toLocaleString('en-US');
      for (const [name, source] of Object.entries(sources)) {
        // pricing-data.ts holds competitor figures such as "1,000 runs".
        if (name === 'pricing-data.ts') continue;
        // "per 1,000" is a rate unit, not an allowance.
        const prose = source.replaceAll(`per ${formatted}`, '');
        assert.ok(!prose.includes(formatted), `${name} hardcodes ${id}.${key} (${formatted})`);
      }
    }
  }
});

test('small plan limits are not written as literal numbers next to their unit', () => {
  const units = {
    maxMonitors: 'monitors',
    maxTeamMembers: 'team members',
    maxProjects: 'projects',
    maxStatusPages: 'status pages',
    runningCapacity: 'concurrent',
    sreInvestigationUnitsIncluded: 'AI SRE',
  };
  for (const id of paidPlans) {
    for (const [key, unit] of Object.entries(units)) {
      const value = Number(catalog[id].limits[key]).toLocaleString('en-US');
      const literal = new RegExp(`(^|[^\\w$.])${value} ${unit}`);
      for (const [name, source] of Object.entries(sources)) {
        assert.ok(!literal.test(source), `${name} hardcodes "${value} ${unit}" (${id}.${key})`);
      }
    }
  }
  for (const [name, source] of Object.entries(sources)) {
    assert.ok(!/\b\d+ concurrent\b/.test(source), `${name} hardcodes a concurrent-run count`);
  }
});

test('plan cards are built from the catalog', () => {
  const page = sources['pricing/page.tsx'];
  for (const id of paidPlans) assert.match(page, new RegExp(`planFeatureList\\('${id}', catalog\\.${id}\\.limits\\)`));
});

test('the pricing page shows the Free limits from the catalog', () => {
  const page = sources['pricing/page.tsx'];
  assert.match(page, /FREE_PLAN_FEATURES/);
  assert.match(page, /catalog\.free\.monthlyPriceCents/);
  assert.match(page, /catalog\.free\.name/);
  assert.match(page, /cta: 'Start free'/);
  assert.match(pricingCopy, /export const FREE_PLAN_FEATURES: PlanFeature\[\]/);
  assert.match(pricingCopy, /const freeLimits = catalog\.free\.limits/);
  for (const key of freeLimitKeys) {
    assert.ok(pricingCopy.includes(`freeLimits.${key}`), `FREE_PLAN_FEATURES should read catalog.free.limits.${key}`);
    assert.ok(page.includes(`catalog.free.limits.${key}`), `the pricing page Free column should read catalog.free.limits.${key}`);
  }
  const table = page.split('const comparisonFeatures')[1].split('function ComparisonCell')[0];
  const rows = table.match(/\{ name: '/g) ?? [];
  assert.ok(rows.length > 0);
  assert.equal((table.match(/\bfree:/g) ?? []).length, rows.length, 'every comparison row needs a Free value');
  assert.ok(page.includes("['Free', item.free], ['Plus', item.plus], ['Pro', item.pro], ['Enterprise', item.enterprise]"));
  assert.ok(page.indexOf("['Free'") < page.indexOf("['Plus'"), 'Free is the first compare column');
});

test('plan figures in the billing guide match the catalog', () => {
  const guide = read('../content/docs/app/admin/subscription.mdx');
  const { plus, pro } = catalog;
  const usd = (cents) => `$${(cents / 100).toLocaleString('en-US')}`;
  const cap = (plan) => plan.limits.defaultSpendingLimitCents;
  for (const text of [
    `The default cap is ${usd(cap(plus))} on Plus and ${usd(cap(pro))} on Pro.`,
    `about ${usd(plus.monthlyPriceCents + cap(plus))} on Plus or ${usd(pro.monthlyPriceCents + cap(pro))} on Pro before taxes`,
    `Pro includes ${pro.limits.maxTeamMembers} members`,
    `sets the total, up to ${pro.maxTotalMembers}.`,
    `costs ${usd(pro.extraMemberPriceCents)} per month`,
    `For more than ${pro.maxTotalMembers} members`,
  ]) {
    assert.ok(guide.includes(text), `subscription.mdx should say "${text}"`);
  }
});
