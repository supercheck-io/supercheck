import { expect, type BrowserContext, type Page } from '@playwright/test';
import { test } from '../../fixtures/access';

import { captureFixturePage } from '../../fixtures/checkpoint.fixture';
import { waitForHydration } from '../../utils/hydration';
import { firstRunForm, monitorNames, purgeCreatedItems, SIGN_UP_GATED, signUpFreshCreator } from '../../utils/setup-test-data';

test.describe('Project setup skip and resume @setup', SIGN_UP_GATED, () => {
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser, baseURL }) => {
    const creator = await signUpFreshCreator(browser, baseURL ?? '', 'skip');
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

  test('someone without a website reaches the dashboard and can open the form again later @critical', async () => {
    await expect(firstRunForm(page)).toBeVisible({ timeout: 30_000 });
    await waitForHydration(page);
    await page.getByRole('button', { name: "I don't have a website to check yet" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByTestId('next-steps')).toBeVisible({ timeout: 30_000 });
    expect(await monitorNames(page.request)).toEqual([]);

    await page.getByRole('link', { name: 'Add a website' }).click();
    await expect(page).toHaveURL(/\/setup$/);
    await expect(firstRunForm(page)).toBeVisible({ timeout: 30_000 });
  });
});
