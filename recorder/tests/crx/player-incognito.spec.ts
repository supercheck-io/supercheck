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

import { dumpLogHeaders, expect, test } from './crxRecorderTest';
import { editCode } from './utils';

test('should play in incognito', async ({ configureRecorder, attachRecorder, page, baseURL, extensionServiceWorker }) => {
  await configureRecorder({ playInIncognito: true });

  const recorderPage = await attachRecorder(page);
  await recorderPage.getByTitle('Record', { exact: true }).click();

  await editCode(recorderPage, `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('${baseURL}/input/textarea.html');
  await page.locator('textarea').fill('some test');
});`);

  const incognitoPagePromise = extensionServiceWorker.evaluate(url => new Promise<void>(resolve => {
    chrome.tabs.onUpdated.addListener((_, changes, tab) => {
      if (!tab.incognito || changes.url !== url)
        return;
      resolve();
    });
  }), `${baseURL}/input/textarea.html`);

  await recorderPage.getByTitle('Resume (F8)').click();
  await incognitoPagePromise;

  await expect.poll(dumpLogHeaders(recorderPage)).toEqual([
    `► Navigate to "/input/textarea.html"( ${baseURL}/input/textarea.html ) ✅ — XXms`,
    `► Fill \"some test\"( page.locator('textarea') ) ✅ — XXms`,
  ]);
});

test('should close and reopen incognito window on replay', async ({ configureRecorder, attachRecorder, page, baseURL, extensionServiceWorker }) => {
  await configureRecorder({ playInIncognito: true });

  const recorderPage = await attachRecorder(page);
  await recorderPage.getByTitle('Record', { exact: true }).click();

  await editCode(recorderPage, `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('${baseURL}/input/textarea.html');
  await page.locator('textarea').fill('some test');
});`);

  const getIncognitoTabs = async () => await extensionServiceWorker.evaluate(() => chrome.tabs.query({}).then(ts => ts.filter(t => t.incognito).map(t => ({ id: t.id!, url: t.url }))));
  const replayedUrl = `${baseURL}/input/textarea.html`;
  const expectedLog = [
    `► Navigate to "/input/textarea.html"( ${replayedUrl} ) ✅ — XXms`,
    `► Fill \"some test\"( page.locator('textarea') ) ✅ — XXms`,
  ];

  // Resume stays enabled until the click reaches the player, so first wait for the
  // replay to reach its incognito tab, then for it to finish.
  await recorderPage.getByTitle('Resume (F8)').click();
  await expect.poll(getIncognitoTabs).toEqual([expect.objectContaining({ url: replayedUrl })]);
  await expect(recorderPage.getByTitle('Resume (F8)')).not.toBeDisabled();
  await expect.poll(dumpLogHeaders(recorderPage)).toEqual(expectedLog);
  const [{ id: tabId }] = await getIncognitoTabs();

  // The second replay closes that window and replays in a new incognito tab.
  await recorderPage.getByTitle('Resume (F8)').click();
  await expect.poll(async () => (await getIncognitoTabs()).map(t => t.id !== tabId && t.url === replayedUrl)).toEqual([true]);
  await expect(recorderPage.getByTitle('Resume (F8)')).not.toBeDisabled();
  await expect.poll(dumpLogHeaders(recorderPage)).toEqual(expectedLog);
});
