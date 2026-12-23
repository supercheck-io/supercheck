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

test('does not change a line the user wrote that equals the recorded one', () => {
  const fill = (text: string) => `  await page.getByLabel('Email').fill('${text}');`;
  for (const between of [[], ['  // again']]) {
    const edited = [goto, fill('a'), ...between, fill('a')];
    expect(mergeRecordedActions(code(...edited), [goto, fill('a')], [goto, fill('ab')])).toBe(code(...edited, fill('ab')));
  }
});

test('updates the last of two equal recorded actions', () => {
  expect(mergeRecordedActions(code(goto, click, click), [goto, click, click], [goto, click, '  // changed'])).toBe(code(goto, click, '  // changed'));
});

test('removes a line the recording dropped', () => {
  expect(mergeRecordedActions(code(goto, click, '  // note'), [goto, click], [goto])).toBe(code(goto, '  // note'));
});

test('adds a new action inside a test that is closed in another style', () => {
  for (const close of ['})', '  });', '});\n'])
    expect(mergeRecordedActions(`test('test', async () => {\n${goto}\n${close}`, [goto], [goto, click])).toBe(`test('test', async () => {\n${goto}\n${click}\n${close}`);
});

test('adds a new action inside the test when more code follows it', () => {
  const trailing = [
    '\n// checked by the shop team',
    ' // end of test',
    `\n\ntest.afterEach(async ({ page }) => {\n  await page.close();\n});`,
    `\n\ntest('second', async ({ page }) => {\n  await page.goto('https://example.com/two');\n});`,
    // not JavaScript, so it cannot be parsed
    `\n\nfunction price(text: string) {\n  return Number(text);\n}`,
    `\n\ntest.afterEach(async ({ page }: { page: Page }) => {\n  await page.close();\n});`,
  ];
  for (const text of trailing)
    expect(mergeRecordedActions(code(goto) + text, [goto], [goto, click])).toBe(code(goto, click) + text);
});

test('adds a new action to a test that is closed on its first line', () => {
  expect(mergeRecordedActions(`test('test', async ({ page }) => {});`, [], [goto])).toBe(`test('test', async ({ page }) => {\n${goto}\n});`);
});

test('adds actions at the end when the test has no closing line', () => {
  expect(mergeRecordedActions('// draft', [], [goto])).toBe(`// draft\n${goto}`);
});
