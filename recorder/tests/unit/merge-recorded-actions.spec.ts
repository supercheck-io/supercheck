import { expect, test } from '@playwright/test';
import { mergeRecordedActions } from '../../src/server/recorder/mergeRecordedActions';

const goto = `  await page.goto('https://example.com/');`;
const click = `  await page.getByRole('button').click();`;
const code = (...lines: string[]) => [`import { test, expect } from '@playwright/test';`, '', `test('test', async ({ page }) => {`, ...lines, '});'].join('\n');

test('adds a new action below the lines the user wrote', () => {
  const edited = code(goto, '  // the shop has to be open', `  await expect(page.locator('#out')).toHaveText(/open/);`);
  expect(mergeRecordedActions(edited, [goto], [goto, click])).toBe(
      code(goto, '  // the shop has to be open', `  await expect(page.locator('#out')).toHaveText(/open/);`, click));
});

test('updates the last recorded action in place while its line is untouched', () => {
  const fill = (text: string) => `  await page.getByLabel('Email').fill('${text}');`;
  expect(mergeRecordedActions(code(goto, fill('a'), '  // note'), [goto, fill('a')], [goto, fill('ab')])).toBe(code(goto, fill('ab'), '  // note'));
});

test('keeps a line the user changed and adds the updated action', () => {
  const edited = `  await page.getByRole('button', { name: 'Buy' }).click();`;
  const withDialog = `  page.once('dialog', dialog => {\n    dialog.dismiss().catch(() => {});\n  });\n${click}`;
  expect(mergeRecordedActions(code(goto, edited), [goto, click], [goto, withDialog])).toBe(code(goto, edited, withDialog));
});

test('removes a line the recording dropped', () => {
  expect(mergeRecordedActions(code(goto, click, '  // note'), [goto, click], [goto])).toBe(code(goto, '  // note'));
});

test('adds a new action inside a test that is closed in another style', () => {
  for (const close of ['})', '  });', '});\n'])
    expect(mergeRecordedActions(`test('test', async () => {\n${goto}\n${close}`, [goto], [goto, click])).toBe(`test('test', async () => {\n${goto}\n${click}\n${close}`);
});

test('adds actions at the end when the test has no closing line', () => {
  expect(mergeRecordedActions('// draft', [], [goto])).toBe(`// draft\n${goto}`);
});
