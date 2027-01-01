/**
 * Copyright (c) Rui Figueira.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import fs from 'fs';
import path from 'path';
import { test, expect } from './crxRecorderTest';
import { getCode } from './utils';

test('should record @smoke', async ({ page, attachRecorder, recordAction, baseURL }) => {
  const recorderPage = await attachRecorder(page);

  await recordAction(() => page.goto(`${baseURL}/input/textarea.html`));
  await recordAction(() => page.locator('textarea').click());
  await recordAction(() => page.locator('textarea').fill('test'));

  const code = `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('${baseURL}/input/textarea.html');
  await page.locator('textarea').click();
  await page.locator('textarea').fill('test');
});`;

  await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
});


test('should attach two pages', async ({ context, page, attachRecorder, recordAction, baseURL }) => {

  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/empty.html`));

  const page1 = await context.newPage();
  await attachRecorder(page1);
  await recordAction(() => page1.goto(`${baseURL}/input/textarea.html`));

  const code = `import { test, expect } from '@playwright/test';

test('test', async ({ page, context }) => {
  await page.goto('${baseURL}/empty.html');
  const page1 = await context.newPage();
  await page1.goto('${baseURL}/input/textarea.html');
});`;

  await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
});


test('should detach pages', async ({ context, page, attachRecorder, baseURL }) => {

  const recorderPage = await attachRecorder(page);
  await page.goto(`${baseURL}/empty.html`);

  const page1 = await context.newPage();
  await attachRecorder(page1);
  await page1.goto(`${baseURL}/input/textarea.html`);

  await Promise.all([
    expect(page.locator('x-pw-glass')).toBeAttached(),
    expect(page1.locator('x-pw-glass')).toBeAttached(),
  ]);

  await recorderPage.close();

  await Promise.all([
    expect(page.locator('x-pw-glass')).toBeHidden(),
    expect(page1.locator('x-pw-glass')).toBeHidden(),
  ]);

  await page1.close();
});

test('should inspect element', async ({ page, attachRecorder, baseURL }) => {

  const recorderPage = await attachRecorder(page);
  await page.goto(`${baseURL}/input/textarea.html`);

  await recorderPage.getByTitle('Record', { exact: true }).click();
  await recorderPage.getByTitle('Pick locator').click();

  await page.locator('textarea').click();

  await expect(recorderPage.locator('.split-view-sidebar .CodeMirror-line')).toHaveText(`locator('textarea')`);
});

test('should record popups', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  await mockPaths({
    'popup/root.html': `<button onclick="window.open('./popup.html')">Open popup</button>`,
  });

  const recorderPage = await attachRecorder(page);

  await recordAction(() => page.goto(`${baseURL}/popup/root.html`));

  // The popup is recorded asynchronously after the click; stop recording only
  // after it has been seen, otherwise the pending page1 action is dropped.
  const popupPromise = page.waitForEvent('popup');
  await recordAction(() => page.locator('button').click());
  await popupPromise;

  const code = `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('${baseURL}/popup/root.html');
  const page1Promise = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Open popup' }).click();
  const page1 = await page1Promise;
});`;

  await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
  await recorderPage.getByTitle('Record', { exact: true }).click();
});

// What the browser reports for presses in a row; locator.click() always starts at one.
async function press(page: Page, clickCount: number) {
  await page.mouse.down({ clickCount });
  await page.mouse.up({ clickCount });
}

for (const doubleClick of [true, false]) {
  test(`should record clicks that follow ${doubleClick ? 'a double click' : 'two slower clicks'}`, async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
    await mockPaths({ 'clicks.html': `<button onclick="window.count = (window.count || 0) + 1">Add</button>` });
    const recorderPage = await attachRecorder(page);
    await recordAction(() => page.goto(`${baseURL}/clicks.html`));
    await page.getByRole('button', { name: 'Add' }).hover();

    for (let clickCount = 1; clickCount <= 5; clickCount++) {
      await press(page, clickCount);
      if (doubleClick && clickCount === 1)
        continue;
      await expect.poll(async () => {
        const code = await getCode(recorderPage);
        return code.split('.click()').length - 1 + 2 * (code.split('.dblclick()').length - 1);
      }).toBe(clickCount);
      await expect.poll(() => page.evaluate(() => (window as any).count)).toBe(clickCount);
      await page.waitForTimeout(100);
    }
    expect((await getCode(recorderPage)).includes('.dblclick()')).toBe(doubleClick);
  });
}

const recordedClicks = (code: string) => code.split('.click(').length - 1 + 2 * (code.split('.dblclick(').length - 1);

// Each click blocks the page, so most of the next ones arrive while the recorder still performs the one before.
const slowClicks = `<button id="a">First</button><button id="b">Second</button><input type="checkbox">
  <script>window.seen = []; document.addEventListener('click', e => {
    seen.push(e.target.textContent || String(e.target.checked));
    for (const end = performance.now() + 400; performance.now() < end;);
  });</script>`;

for (const quick of [true, false]) {
  test(`should record ${quick ? 'quick' : 'separate'} clicks made while the page is busy`, async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
    await mockPaths({ 'slow.html': slowClicks });
    const recorderPage = await attachRecorder(page);
    await recordAction(() => page.goto(`${baseURL}/slow.html`));
    await page.locator('#a').hover();

    // not awaited: the browser answers only when the page has handled the press
    const presses: Promise<void>[] = [];
    for (const [index, delay] of [100, 300, 200, 100, 250].entries()) {
      const clickCount = quick ? index + 1 : 1;
      presses.push(page.mouse.down({ clickCount }));
      await recorderPage.waitForTimeout(60);
      presses.push(page.mouse.up({ clickCount }));
      await recorderPage.waitForTimeout(delay - 60);
    }
    await Promise.all(presses);

    await expect.poll(async () => recordedClicks(await getCode(recorderPage)), { timeout: 10_000 }).toBe(5);
    // nothing more comes
    await page.waitForTimeout(1000);
    expect(recordedClicks(await getCode(recorderPage))).toBe(5);
    expect(await page.evaluate(() => (window as any).seen)).toEqual(Array(5).fill('First'));
  });
}

test('should record clicks on several elements in order while the page is busy', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  await mockPaths({ 'slow.html': slowClicks });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/slow.html`));
  const boxes = await Promise.all(['#a', '#b', 'input'].map(async selector => (await page.locator(selector).boundingBox())!));

  const input: Promise<void>[] = [];
  for (const box of [...boxes, boxes[2], boxes[0]]) {
    input.push(page.mouse.move(box.x + box.width / 2, box.y + box.height / 2), page.mouse.down());
    await recorderPage.waitForTimeout(60);
    input.push(page.mouse.up());
    await recorderPage.waitForTimeout(90);
  }
  await Promise.all(input);

  await expect.poll(async () => (await getCode(recorderPage)).split('\n').slice(4, -1), { timeout: 10_000 }).toEqual([
    `  await page.getByRole('button', { name: 'First' }).click();`,
    `  await page.getByRole('button', { name: 'Second' }).click();`,
    `  await page.getByRole('checkbox').check();`,
    `  await page.getByRole('checkbox').uncheck();`,
    `  await page.getByRole('button', { name: 'First' }).click();`,
  ]);
  expect(await page.evaluate(() => (window as any).seen)).toEqual(['First', 'Second', 'true', 'false', 'First']);
});

test('should not click the next row when the row of a waiting click is gone', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  await mockPaths({ 'rows.html': `<html><ul><li><button>Delete</button></li><li><button>Delete</button></li><li><button>Delete</button></li></ul><script>
    document.addEventListener('click', e => {
      e.target.closest('li').remove();
      for (const end = performance.now() + 600; performance.now() < end;);
    });</script>` });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/rows.html`));
  await page.getByRole('button').first().hover();
  const presses: Promise<void>[] = [];
  for (let i = 0; i < 2; i++) {
    presses.push(page.mouse.down(), page.mouse.up());
    // the second click comes before the first one is performed
    await recorderPage.waitForTimeout(50);
  }
  await Promise.all(presses);
  await expect(page.locator('li')).toHaveCount(2);
  await page.waitForTimeout(1500);
  await expect(page.locator('li')).toHaveCount(2);
  expect(recordedClicks(await getCode(recorderPage))).toBe(1);
});

test('should press a focused button with Enter and with Space', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  await mockPaths({ 'keys.html': `<html><button onclick="this.dataset.clicks = +(this.dataset.clicks || 0) + 1">Save</button><form onsubmit="window.sent = true; return false"><input><button>Send</button></form>` });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/keys.html`));
  await page.locator('button').first().focus();
  await recordAction(() => page.keyboard.press('Enter'));
  await expect(page.locator('button').first()).toHaveAttribute('data-clicks', '1');
  // the recorder has performed the key
  await page.waitForTimeout(500);
  await recordAction(() => page.keyboard.press('Space'));
  await expect(page.locator('button').first()).toHaveAttribute('data-clicks', '2');
  await page.waitForTimeout(500);
  await page.locator('input').focus();
  await recordAction(() => page.keyboard.press('Enter'));
  await expect.poll(() => page.evaluate(() => (window as any).sent)).toBe(true);
  expect((await getCode(recorderPage)).split('\n').slice(4, -1).map(line => /press\('(.+)'\)/.exec(line)?.[1])).toEqual(['Enter', ' ', 'Enter']);
});

test('should record the first click on a field while the page is busy', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  await mockPaths({ 'field.html': `<html><button>Add</button><input onclick="this.dataset.clicks = +(this.dataset.clicks || 0) + 1"><script>
    document.querySelector('button').addEventListener('click', () => { for (const end = performance.now() + 600; performance.now() < end;); });</script>` });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/field.html`));
  const boxes = await Promise.all(['button', 'input'].map(async selector => (await page.locator(selector).boundingBox())!));
  const presses: Promise<void>[] = [];
  for (const box of boxes) {
    presses.push(page.mouse.move(box.x + box.width / 2, box.y + box.height / 2), page.mouse.down(), page.mouse.up());
    await recorderPage.waitForTimeout(400);
  }
  await Promise.all(presses);
  await expect.poll(async () => (await getCode(recorderPage)).split('\n').slice(4, -1)).toEqual([
    `  await page.getByRole('button', { name: 'Add' }).click();`,
    `  await page.getByRole('textbox').click();`,
  ]);
  await expect(page.locator('input')).toHaveAttribute('data-clicks', '1');
});

test('should check and uncheck a checkbox that is double-clicked', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  await mockPaths({ 'box.html': `<html><input type="checkbox">` });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/box.html`));
  await page.locator('input').dblclick();
  await expect.poll(async () => (await getCode(recorderPage)).split('\n').slice(4, -1)).toEqual([
    `  await page.getByRole('checkbox').check();`,
    `  await page.getByRole('checkbox').uncheck();`,
  ]);
  await page.waitForTimeout(500);
  await expect(page.locator('input')).not.toBeChecked();
});

test('should record a press that is held while the recorder clicks', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  await mockPaths({ 'clicks.html': `<button onclick="window.count = (window.count || 0) + 1">Add</button>` });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/clicks.html`));
  await page.locator('button').hover();
  await press(page, 1);
  await page.waitForTimeout(100);
  await page.mouse.down();
  await expect.poll(() => page.evaluate(() => (window as any).count)).toBe(1);
  await page.mouse.up();

  await expect.poll(async () => recordedClicks(await getCode(recorderPage))).toBe(2);
  await expect.poll(() => page.evaluate(() => (window as any).count)).toBe(2);
});

for (const [text, delay] of [['hello', 100], ['hello world', 100], ['hello world', 10], ['hello world', 250]] as const) {
  test(`should keep the text a triple click selected in "${text}" with ${delay} ms between clicks`, async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
    await mockPaths({ 'field.html': `<html><input value="${text}"></html>` });
    const recorderPage = await attachRecorder(page);
    await recordAction(() => page.goto(`${baseURL}/field.html`));
    await page.getByRole('textbox').hover({ position: { x: 15, y: 10 } });
    for (const clickCount of [1, 2, 3]) {
      await page.mouse.down({ clickCount });
      await page.waitForTimeout(40);
      await page.mouse.up({ clickCount });
      await page.waitForTimeout(delay);
    }
    // the recorder has performed its clicks
    await page.waitForTimeout(300);
    expect(await page.getByRole('textbox').evaluate((input: HTMLInputElement) => input.value.substring(input.selectionStart!, input.selectionEnd!))).toBe(text);
    await page.keyboard.type('Beta');

    await expect(page.getByRole('textbox')).toHaveValue('Beta');
    await expect.poll(() => getCode(recorderPage)).toContain(`.fill('Beta')`);
  });
}

test('should record every click on the same element', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  // the browser's own menu would keep the window from closing
  await mockPaths({
    'clicks.html': `<body oncontextmenu="return false"><button id="add">Add</button><button id="menu" onclick="this.textContent = this.textContent === 'Open' ? 'Close' : 'Open'">Open</button>
      <script>window.seen = []; for (const type of ['click', 'dblclick', 'contextmenu']) document.addEventListener(type, e => seen.push(type + ' ' + e.target.id));</script>`,
  });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/clicks.html`));

  // the pointer stays on the button after its first click
  for (let i = 0; i < 3; i++)
    await recordAction(() => page.locator('#add').click());
  for (let i = 0; i < 3; i++)
    await recordAction(() => page.locator('#menu').click());
  for (let i = 0; i < 2; i++)
    await recordAction(() => page.locator('#add').dblclick());
  for (let i = 0; i < 2; i++)
    await recordAction(() => page.locator('#add').click({ button: 'right' }));

  const code = `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('${baseURL}/clicks.html');
  await page.getByRole('button', { name: 'Add' }).click();
  await page.getByRole('button', { name: 'Add' }).click();
  await page.getByRole('button', { name: 'Add' }).click();
  await page.getByRole('button', { name: 'Open' }).click();
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Open' }).click();
  await page.getByRole('button', { name: 'Add' }).dblclick();
  await page.getByRole('button', { name: 'Add' }).dblclick();
  await page.getByRole('button', { name: 'Add' }).click({
    button: 'right'
  });
  await page.getByRole('button', { name: 'Add' }).click({
    button: 'right'
  });
});`;

  await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
  expect(await page.evaluate(() => (window as any).seen)).toEqual([
    ...Array(3).fill('click add'),
    ...Array(3).fill('click menu'),
    'click add', 'click add', 'dblclick add',
    'click add', 'click add', 'dblclick add',
    'contextmenu add', 'contextmenu add',
  ]);
});

test('should record two clicks when the second is too slow for a double-click', async ({ page, attachRecorder, baseURL, mockPaths, recordAction }) => {
  await mockPaths({
    'clicks.html': `<button onclick="this.dataset.clicks = +(this.dataset.clicks || 0) + 1">Add</button>`,
  });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/clicks.html`));

  const button = page.locator('button');
  await recordAction(() => button.click());
  // the browser still counts this click as the second of a double-click
  await recordAction(async () => {
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
  });

  expect((await getCode(recorderPage)).split('\n').slice(4, -1)).toEqual(Array(2).fill(`  await page.getByRole('button', { name: 'Add' }).click();`));
  await expect(button).toHaveAttribute('data-clicks', '2');
});

test('should record a file on the hidden input that a button opens', async ({ page, attachRecorder, baseURL, basePath, mockPaths, recordAction }) => {
  await mockPaths({
    'upload.html': `<button onclick="avatar.click()">Upload</button><input type="file" id="avatar" style="display: none">`,
  });
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/upload.html`));

  const fileChooserPromise = page.waitForEvent('filechooser');
  await recordAction(() => page.locator('button').click());
  const fileChooser = await fileChooserPromise;
  await recordAction(() => fileChooser.setFiles(`${basePath}/file-to-upload.txt`));

  expect((await getCode(recorderPage)).split('\n').slice(4, -1)).toEqual([
    `  await page.getByRole('button', { name: 'Upload' }).click();`,
    `  await page.locator('#avatar').setInputFiles('file-to-upload.txt');`,
  ]);
});

test('should record with all supported actions and assertions', async ({ context, page, recorderPage, baseURL, mockPaths, recordAction, recordAssertion, attachRecorder, basePath }) => {
  await mockPaths({
    'root.html': `<html>
      <body>
      <input type="checkbox">
      <button onclick="this.innerText = 'button clicked'">button</button>
      <input type="text">
      <select><option>A</option><option>B</option></select>
      <input type="file">
      <div>Some long text</div>
      </body>
    </html>`,
  });

  // navigate
  await recordAction(() => page.goto(`${baseURL}/root.html`));
  // check
  await recordAction(() => page.locator('[type=checkbox]').click());
  // click
  await recordAction(() => page.locator('button').click());
  // uncheck
  await recordAction(() => page.locator('[type=checkbox]').click());
  // fill
  await recordAction(() => page.locator('[type=text]').fill('Hello world'));
  // press
  await recordAction(() => page.locator('[type=text]').press('Tab'));
  // select
  await recordAction(async () => {
    await page.locator('select').focus();
    await page.locator('select').selectOption('B');
  });
  // setInputFiles
  await recordAction(async () => {
    await page.locator('[type=file]').focus();
    await page.locator('[type=file]').setInputFiles(`${basePath}/file-to-upload.txt`);
  });
  // openPage
  const page1 = await recordAction(async () => {
    const newPage = await context.newPage();
    await attachRecorder(newPage);
    return newPage;
  });
  // closePage
  await recordAction(() => page1.close());

  // record assertions
  await recordAssertion(page.getByRole('checkbox'), 'assertValue');
  await recordAssertion(page.locator('[type=text]'), 'assertValue');
  await recordAssertion(page.locator('select'), 'assertValue');
  await recordAssertion(page.locator('div'), 'assertText');
  await recordAssertion(page.locator('div'), 'assertVisible');
  await recordAssertion(page.locator('body'), 'assertSnapshot');

  await recorderPage.getByTitle('Record', { exact: true }).click();

  const code = `import { test, expect } from '@playwright/test';

test('test', async ({ page, context }) => {
  await page.goto('${baseURL}/root.html');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'button' }).click();
  await page.getByRole('checkbox').uncheck();
  await page.getByRole('textbox').fill('Hello world');
  await page.getByRole('textbox').press('Tab');
  await page.getByRole('combobox').selectOption('B');
  await page.getByRole('button', { name: 'Choose File' }).setInputFiles('file-to-upload.txt');
  const page1 = await context.newPage();
  await page1.close();
  await expect(page.getByRole('checkbox')).not.toBeChecked();
  await expect(page.getByRole('textbox')).toHaveValue('Hello world');
  await expect(page.getByRole('combobox')).toHaveValue('B');
  await expect(page.locator('div')).toContainText('Some long text');
  await expect(page.getByText('Some long text')).toBeVisible();
  await expect(page.locator('body')).toMatchAriaSnapshot(\`
    - checkbox
    - button "button clicked"
    - textbox: Hello world
    - combobox:
      - option "A"
      - option "B" [selected]
    - button "Choose File"
    - text: Some long text
    \`);
});`;

  await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
});

test('should record with custom testid', async ({ page, attachRecorder, recordAction, baseURL, extensionServiceWorker }) => {
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/empty.html`));
  await page.setContent(`
    <button data-testid='btn-testid'>Button</button>
    <button data-foobar='btn-foobar'>Button</button>
  `);
  await extensionServiceWorker.evaluate(async () => {
    await (globalThis as any).setTestIdAttributeName('data-foobar');
  });
  // injected recorder poll period
  await page.waitForTimeout(1000);
  await recordAction(() => page.locator('button').first().click());
  await recordAction(() => page.locator('button').nth(1).click());

  await recorderPage.getByTitle('Record', { exact: true }).click();

  const code = `import { test, expect } from '@playwright/test';

test.use({
  testIdAttribute: 'data-foobar'
});

test('test', async ({ page }) => {
  await page.goto('${baseURL}/empty.html');
  await page.locator('[data-testid="btn-testid"]').click();
  await page.getByTestId('btn-foobar').click();
});`;

  await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
});

test('should record oopif frames', async ({ page, attachRecorder, recordAction, server, browserMajorVersion }) => {
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(server.PREFIX + '/dynamic-oopif.html'));
  await recordAction(() => page.locator('iframe').contentFrame().locator('div:nth-child(21)').click({ position: { x: 0, y: 0 } }));

  await recorderPage.getByTitle('Record', { exact: true }).click();

  const code = `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('${server.PREFIX}/dynamic-oopif.html');
  await page.locator('iframe').contentFrame().locator('div:nth-child(21)').click();
});`;

  await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
});

test.fixme('should start recording with configured language', async ({ page, attachRecorder, configureRecorder }) => {
  {
    await configureRecorder({ targetLanguage: 'python-pytest' });
    const recorderPage = await attachRecorder(page);
    await expect(recorderPage.locator('.source-chooser')).toHaveValue('python-pytest');
    const code = `import re
from playwright.sync_api import Page, expect


def test_example(page: Page) -> None:
`;

    await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
    await recorderPage.close();
  }

  // flaky, probably due to asynchronous nature of page detach when recorder page is closed
  await page.waitForTimeout(2000);

  {
    // change again
    await configureRecorder({ targetLanguage: 'csharp-nunit' });
    const recorderPage = await attachRecorder(page);
    await expect(recorderPage.locator('.source-chooser')).toHaveValue('csharp-nunit');
    const code = `using Microsoft.Playwright.NUnit;
using Microsoft.Playwright;

[Parallelizable(ParallelScope.Self)]
[TestFixture]
public class Tests : PageTest
{
    [Test]
    public async Task MyTest()
    {
    }
}
`;
    await expect(recorderPage.locator('.CodeMirror-line')).toHaveText(code.split('\n'));
    await recorderPage.close();
  }
});

const langs = {
  'javascript': ['example.js', 'javascript.js'],
  'playwright-test': ['example.spec.ts', 'playwright-test.ts'],
  'java-junit': ['TestExample.java', 'java-junit.java'],
  'java': ['Example.java', 'java.java'],
  'python-pytest': ['test_example.py', 'python-pytest.py'],
  'python': ['example.py', 'python.py'],
  'python-async': ['example.py', 'python-async.py'],
  'csharp-mstest': ['Tests.cs', 'csharp-mstest.cs'],
  'csharp-nunit': ['Tests.cs', 'csharp-nunit.cs'],
  'csharp': ['Example.cs', 'csharp.cs'],
};

// The Supercheck extension enforces a single target language (Playwright Test)
// and no longer exposes the experimental source chooser, so these upstream
// multi-language save tests are not applicable.
for (const [lang, [suggestedFilename, filename]] of Object.entries(langs)) {
  test.fixme(`should save ${lang}`, async ({ page, attachRecorder, recordAction, baseURL, configureRecorder }) => {
    await configureRecorder({ experimental: true });
    const recorderPage = await attachRecorder(page);

    // this ensures that default language can also be saved
    if ((await recorderPage.locator('.source-chooser').inputValue()) !== lang)
      await recorderPage.locator('.source-chooser').selectOption(lang);

    await recordAction(() => page.goto(`${baseURL}/input/textarea.html`));
    await recordAction(() => page.locator('textarea').click());
    await recordAction(() => page.locator('textarea').fill('test'));

    await recorderPage.getByTitle('Record', { exact: true }).click();
    await recorderPage.getByTitle('Save').click();

    const filenameFld = recorderPage.getByRole('dialog').getByPlaceholder('Enter file name');

    await expect(filenameFld).toHaveValue(suggestedFilename);
    await filenameFld.fill(filename);

    const [download] = await Promise.all([
      recorderPage.waitForEvent('download'),
      recorderPage.getByRole('dialog').getByRole('button', { name: 'Save' }).click(),
    ]);

    const downloadedFilename = download.suggestedFilename();
    const code = await new Promise<string>(resolve => {
      let text = '';
      download.createReadStream().then(stream => {
        stream.on('data', chunk => {
          text += chunk.toString();
        });
        stream.on('end', () => resolve(text));
      });
    });

    expect({ downloadedFilename, code }).toEqual({
      downloadedFilename: filename,
      code: fs.readFileSync(path.join(__dirname, 'code', filename), 'utf8'),
    });
  });
}
