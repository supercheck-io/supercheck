import { expect, type BrowserContext, type Page } from '@playwright/test';
import { test } from '../../fixtures/access';

import { captureFixturePage } from '../../fixtures/checkpoint.fixture';
import { firstRunForm, monitorNames, purgeCreatedItems, SIGN_UP_GATED, signUpFreshCreator, startChecking } from '../../utils/setup-test-data';

test.describe('Project setup create failure @setup', SIGN_UP_GATED, () => {
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser, baseURL }) => {
    const creator = await signUpFreshCreator(browser, baseURL ?? '', 'failure');
    context = creator.context;
    page = creator.page;
  });

  // The creator's page is not a fixture, so save its frame when the test fails.
  test.afterEach(async () => {
    if (page && test.info().status !== test.info().expectedStatus) await captureFixturePage(page, 'creatorPage');
  });

  test.afterAll(async () => {
    // beforeAll can fail before the page exists.
    if (!page) return;
    await purgeCreatedItems(page.request);
    await context.close();
  });

  test('an address that does not exist saves nothing, and a failed create can be tried again without duplicates @critical', async () => {
    // Names under .invalid never exist (RFC 2606).
    await startChecking(page, 'harborgoods.invalid');
    const address = firstRunForm(page).getByLabel('Website address');
    await expect(address).toHaveAccessibleDescription(/can't find harborgoods\.invalid/, { timeout: 30_000 });
    await expect(address).toBeFocused();
    expect(await monitorNames(page.request)).toEqual([]);
    expect(await (await page.request.get('/api/notification-providers')).json()).toEqual([]);

    // Fail the first monitor POST only; the list GET (with a query string) never matches.
    let failed = 0;
    await page.route('**/api/monitors', async (route) => {
      if (route.request().method() !== 'POST' || failed > 0) return route.fallback();
      failed += 1;
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Injected failure' }) });
    });
    await startChecking(page, 'https://example.com');
    await expect(firstRunForm(page).getByRole('alert')).toContainText('Injected failure', { timeout: 30_000 });
    await startChecking(page, 'https://example.com');
    await expect(firstRunForm(page)).toHaveCount(0, { timeout: 60_000 });
    expect(failed).toBe(1);
    expect(await monitorNames(page.request)).toHaveLength(1);
    expect(await (await page.request.get('/api/notification-providers')).json()).toHaveLength(1);
  });
});
