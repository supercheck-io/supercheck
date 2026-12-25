import { expect, test } from '@playwright/test';
import { parse } from '../../src/server/recorder/parser';

const source = (body: string) => `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
${body}
});`;

const recorded = source(`  await page.goto('https://example.com/');
  page.once('dialog', dialog => {
    console.log(\`Dialog message: \${dialog.message()}\`);
    dialog.dismiss().catch(() => {});
  });
  await page.getByRole('button', { name: 'Delete' }).click();
  const page1Promise = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'Open' }).click();
  const page1 = await page1Promise;
  await page1.getByRole('button', { name: 'Pay' }).click();`);

test('reads the lines recorded for a dialog and a new tab', () => {
  const [{ actions }] = parse(recorded);
  expect(actions.map(({ action, frame, location }) => [action.name, frame.pageAlias, location?.line, action.signals])).toEqual([
    ['openPage', 'page', 3, []],
    ['navigate', 'page', 4, []],
    ['click', 'page', 9, [{ name: 'dialog', dialogAlias: '' }]],
    ['click', 'page', 11, [{ name: 'popup', popupAlias: 'page1' }]],
    ['click', 'page1', 13, []],
  ]);
});

test('accepts an edited dialog handler', () => {
  const [{ actions }] = parse(recorded.replace('dialog.dismiss()', 'dialog.accept()'));
  expect(actions[2].action.signals).toEqual([{ name: 'dialog', dialogAlias: '', accept: { promptText: undefined } }]);
  const [{ actions: prompted }] = parse(recorded.replace('dialog.dismiss()', `dialog.accept('It\\'s me')`));
  expect(prompted[2].action.signals).toEqual([{ name: 'dialog', dialogAlias: '', accept: { promptText: `It's me` } }]);
});

test('keeps a dialog handler that decides or computes its answer, and marks it for Resume', () => {
  for (const answer of [
    'dialog.accept(`user-${Date.now()}@x.io`)',
    `dialog.accept(dialog.defaultValue() + '-1')`,
    `dialog.accept(process.env.NAME)`,
    `(dialog.type() === 'confirm' ? dialog.accept() : dialog.dismiss())`,
  ]) {
    const [{ actions }] = parse(recorded.replace('dialog.dismiss()', answer));
    expect(actions[2].action.signals, answer).toEqual([{ name: 'dialog', dialogAlias: '', accept: { unsupported: true } }]);
  }
  const [{ actions }] = parse(recorded.replace('dialog.dismiss()', 'dialog.accept(` two `)'));
  expect(actions[2].action.signals).toEqual([{ name: 'dialog', dialogAlias: '', accept: { promptText: ' two ' } }]);
});

test('rejects events of a tab the test does not have', () => {
  const click = `await page.getByRole('button').click();`;
  expect(() => parse(source(`page1.once('dialog', dialog => dialog.accept());\n${click}`))).toThrow('Invalid action expression');
  expect(() => parse(source(`const page2Promise = page1.waitForEvent('popup');\n${click}`))).toThrow('Invalid action expression');
  expect(() => parse(source(`const page1 = await page1Promise;\nawait page1.getByRole('button').click();`))).toThrow('Invalid page variable');
});
