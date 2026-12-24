import { expect, test } from '@playwright/test';
import { parse } from '../../src/server/recorder/parser';

const source = (options: string) => `import { test, expect } from '@playwright/test';

${options}

test('test', async ({ page }) => {
  await page.getByTestId('buy').click();
});`;

const selector = (options: string) => {
  const [{ actions }] = parse(source(options));
  return (actions[1].action as { selector: string }).selector;
};

test('finds test IDs in the attribute set by test.use', () => {
  expect(selector(`test.use({ testIdAttribute: 'data-qa' });`)).toBe('internal:testid=[data-qa="buy"s]');
  expect(selector('')).toBe('internal:testid=[data-testid="buy"s]');
});

test('rejects a test ID attribute that is not a string', () => {
  expect(() => parse(source('test.use({ testIdAttribute: 1 });'))).toThrow('Invalid string');
});
