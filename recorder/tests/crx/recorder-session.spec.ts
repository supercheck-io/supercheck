import type { Page, Worker } from '@playwright/test';
import { test, expect } from './crxRecorderTest';
import { editCode, getCode } from './utils';

declare function attach(tab: chrome.tabs.Tab, mode?: 'inspecting'): Promise<void>;

// Starts a recording the way the toolbar icon does, in the popup window: the side panel needs a real click.
async function startFromIcon(extensionServiceWorker: Worker, page: Page) {
  const context = page.context();
  const recorderPagePromise = context.waitForEvent('page', p => p.url().includes('/index.html'));
  await page.bringToFront();
  await extensionServiceWorker.evaluate(async () => {
    for (let attempt = 0; typeof (globalThis as any).attach !== 'function' && attempt < 200; attempt++)
      await new Promise(resolve => setTimeout(resolve, 50));
    if ((await chrome.storage.sync.get('sidepanel')).sidepanel !== false) {
      await chrome.storage.sync.set({ sidepanel: false });
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const { id: windowId } = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    await attach(tab);
  });
  return await recorderPagePromise;
}

const isAttached = (extensionServiceWorker: Worker) => extensionServiceWorker.evaluate(async () => {
  const badges = await Promise.all((await chrome.tabs.query({})).map(tab => chrome.action.getTitle({ tabId: tab.id })));
  return badges.some(title => title === 'Recording' || title === 'Inspecting');
});

const recordButton = (recorderPage: Page) => recorderPage.getByTitle('Record', { exact: true });
const resumeButton = (recorderPage: Page) => recorderPage.getByTitle('Resume (F8)');

test('should have shortcuts the browser assigns', async ({ extensionServiceWorker }) => {
  const commands = await extensionServiceWorker.evaluate(() => chrome.commands.getAll());
  for (const name of ['record', 'inspect'])
    expect(commands.find(c => c.name === name)?.shortcut, name).toBeTruthy();
});

test('should show every toolbar button at the default side panel width', async ({ page, extensionServiceWorker }) => {
  const recorderPage = await startFromIcon(extensionServiceWorker, page);
  await recorderPage.setViewportSize({ width: 360, height: 600 });
  for (const title of ['Record', 'Assert snapshot', 'Step over (F10)', 'Clear', 'Toggle color mode'])
    await expect(recorderPage.getByTitle(title, { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(recorderPage.locator('.supercheck-help-button')).toBeInViewport({ ratio: 1 });
});

test('should keep recording after picking a locator', async ({ page, attachRecorder, recordAction, baseURL }) => {
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/input/textarea.html`));

  await recorderPage.getByTitle('Pick locator', { exact: true }).click();
  await expect(page.locator('x-pw-glass').getByTitle('Pick locator', { exact: true })).toHaveClass(/toggled/);
  // still recording: the test cannot be replayed, and a page that opens meanwhile is recorded
  await expect(resumeButton(recorderPage)).toBeDisabled();
  // replaces the goto before it, so the number of lines stays the same
  await page.goto(`${baseURL}/input/textarea.html?picking`);
  await expect.poll(() => getCode(recorderPage)).toContain('textarea.html?picking');
  await expect(page.locator('x-pw-glass').getByTitle('Pick locator', { exact: true })).toHaveClass(/toggled/);
  await page.locator('textarea').click();

  await expect(recorderPage.getByTitle('Pick locator', { exact: true })).not.toHaveClass(/toggled/);
  await expect(recordButton(recorderPage)).toHaveClass(/toggled/);
});

test('should keep recording after the locator shortcut', async ({ context, page, extensionServiceWorker, baseURL }) => {
  const tabPromise = context.waitForEvent('page', p => p.url() === 'about:blank');
  const recorderPage = await startFromIcon(extensionServiceWorker, page);
  const tab = await tabPromise;
  await tab.goto(`${baseURL}/input/textarea.html`);

  // pressing it again while picking changes nothing
  for (let i = 0; i < 2; i++) {
    const badge = await extensionServiceWorker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: '*://*/input/textarea.html' });
      await attach(tab, 'inspecting');
      return await chrome.action.getBadgeText({ tabId: tab.id });
    });
    expect(badge).toBe('REC');
  }
  const pickButton = recorderPage.getByTitle('Pick locator', { exact: true });
  await expect(pickButton).toHaveClass(/toggled/);
  // injected recorder poll period
  await tab.waitForTimeout(1000);
  await tab.locator('textarea').click();
  await expect(pickButton).not.toHaveClass(/toggled/);
  await expect(recordButton(recorderPage)).toHaveClass(/toggled/);

  await tab.waitForTimeout(1000);
  await tab.locator('textarea').click();
  await expect.poll(() => getCode(recorderPage)).toContain(`page.locator('textarea').click()`);
});

test('should record test IDs with the attribute the edited test uses', async ({ page, attachRecorder, recordAction, baseURL }) => {
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/empty.html`));
  await page.setContent(`<button data-qa='buy'>Buy</button>`);
  await recordAction(() => editCode(recorderPage, `import { test, expect } from '@playwright/test';

test.use({ testIdAttribute: 'data-qa' });

test('test', async ({ page }) => {
  await page.goto('${baseURL}/empty.html');
});`));
  // the code is loaded and the page picks up the attribute
  await page.waitForTimeout(1500);
  await recordAction(() => page.locator('button').click());
  expect(await getCode(recorderPage)).toContain(`page.getByTestId('buy').click()`);

  // without the option the test looks for data-testid again
  await page.setContent(`<button data-qa='buy' data-testid='sell'>Buy</button>`);
  await recordAction(() => editCode(recorderPage, `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('${baseURL}/empty.html');
});`));
  await page.waitForTimeout(1500);
  await recordAction(() => page.locator('button').click());
  expect(await getCode(recorderPage)).toContain(`page.getByTestId('sell').click()`);
});

// no recordAction here: it opens the recorder before the option is set
test('should go back to the test ID attribute from the options after clearing', async ({ page, attachRecorder, extensionServiceWorker, baseURL }) => {
  await extensionServiceWorker.evaluate(() => chrome.storage.sync.set({ testIdAttributeName: 'data-qa' }));
  // the background script reads the new setting
  await page.waitForTimeout(1000);
  const recorderPage = await attachRecorder(page);
  await page.goto(`${baseURL}/empty.html`);
  await expect.poll(() => getCode(recorderPage)).toContain('empty.html');
  expect(await getCode(recorderPage)).toContain(`testIdAttribute: 'data-qa'`);
  await page.setContent(`<button data-qa='buy' data-testid='sell'>Buy</button>`);
  await editCode(recorderPage, `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('${baseURL}/empty.html');
});`);
  // the code is loaded and the page picks up the attribute
  await page.waitForTimeout(1500);

  await recorderPage.getByTitle('Clear', { exact: true }).click();
  await expect.poll(() => getCode(recorderPage)).toContain(`testIdAttribute: 'data-qa'`);
  await page.waitForTimeout(1500);
  await page.locator('button').click();
  await expect.poll(() => getCode(recorderPage)).toContain(`page.getByTestId('buy').click()`);
});

test('should keep edits when the next action is recorded', async ({ page, attachRecorder, recordAction, baseURL }) => {
  const recorderPage = await attachRecorder(page);
  await recordAction(() => page.goto(`${baseURL}/input/textarea.html`));

  // the comment is lost when the code is generated again, and the assertion is one the recorder does not know
  const lines = [
    `import { test, expect } from '@playwright/test';`,
    ``,
    `test('test', async ({ page }) => {`,
    `  await page.goto('${baseURL}/input/textarea.html');`,
    `  // the form is ready`,
    `  await expect(page.locator('textarea')).toBeEditable();`,
  ];
  await editCode(recorderPage, [...lines, '});', '// end of the test'].join('\n'));
  await expect(recorderPage.locator('.source-line-error-widget')).toBeVisible();

  await recordAction(() => page.locator('textarea').click());
  expect(await getCode(recorderPage)).toBe([...lines, `  await page.locator('textarea').click();`, '});', '// end of the test'].join('\n'));

  await recordAction(() => page.locator('textarea').press('a'));
  expect(await getCode(recorderPage)).toContain(`  // the form is ready\n`);

  await recorderPage.getByTitle('Clear', { exact: true }).click();
  await expect.poll(() => getCode(recorderPage)).not.toContain('the form is ready');
});

test('should replay in every recording, not only the first', async ({ page, extensionServiceWorker }) => {
  for (let i = 0; i < 2; i++) {
    const recorderPage = await startFromIcon(extensionServiceWorker, page);
    await recordButton(recorderPage).click();
    await expect(resumeButton(recorderPage)).toBeEnabled();
    await recorderPage.close();
    await expect.poll(() => isAttached(extensionServiceWorker)).toBe(false);
  }
});

test('should start again while the recorder is open without its tab', async ({ context, page, extensionServiceWorker }) => {
  const firstTab = context.waitForEvent('page', p => p.url() === 'about:blank');
  const firstRecorder = await startFromIcon(extensionServiceWorker, page);
  await (await firstTab).close();

  const secondRecorder = await startFromIcon(extensionServiceWorker, page);
  await expect(recordButton(secondRecorder)).toHaveClass(/toggled/);
  expect(firstRecorder.isClosed()).toBe(true);
});

test('should start again after the session storage could not be read', async ({ page, extensionServiceWorker }) => {
  const firstRecorder = await startFromIcon(extensionServiceWorker, page);
  await extensionServiceWorker.evaluate(() => {
    const get = chrome.storage.session.get;
    chrome.storage.session.get = () => {
      chrome.storage.session.get = get;
      return Promise.reject(new Error('storage is not available'));
    };
  });
  await firstRecorder.close();
  await expect.poll(() => isAttached(extensionServiceWorker)).toBe(false);

  const secondRecorder = await startFromIcon(extensionServiceWorker, page);
  await expect(recordButton(secondRecorder)).toHaveClass(/toggled/);
});

test('should keep the link to Supercheck when a recording replaces an open one', async ({ page, extensionServiceWorker }) => {
  await startFromIcon(extensionServiceWorker, page);
  await extensionServiceWorker.evaluate(() => chrome.storage.session.set({
    recordingContext: { projectId: 'project', sourceTabId: 1, sourceOrigin: 'http://127.0.0.1:3000', startedAt: Date.now(), pendingStart: true },
  }));

  const recorderPage = await startFromIcon(extensionServiceWorker, page);
  await expect(recordButton(recorderPage)).toHaveClass(/toggled/);
  await expect(recorderPage.getByTitle('Save to Supercheck Playground')).toBeVisible();
});

test('should tell Supercheck when a recording could not be stored', async ({ page, extensionServiceWorker, baseURL }) => {
  await extensionServiceWorker.evaluate(async origin => {
    await chrome.storage.local.set({ supercheckConfig: { instanceUrl: origin } });
    chrome.storage.session.set = () => Promise.reject(new Error('storage is full'));
  }, baseURL!);
  await page.goto(`${baseURL}/empty.html`);

  const answer = await page.evaluate(() => new Promise(resolve => {
    window.addEventListener('message', e => {
      if (['SUPERCHECK_RECORDING_CONTEXT_STORED', 'SUPERCHECK_RECORDING_CONTEXT_ERROR'].includes(e.data?.type))
        resolve([e.data.type, e.data.payload.error]);
    });
    window.postMessage({ type: 'SUPERCHECK_STORE_RECORDING_CONTEXT', payload: { projectId: 'project' } }, '*');
  }));
  expect(answer).toEqual(['SUPERCHECK_RECORDING_CONTEXT_ERROR', 'storage is full']);
});
