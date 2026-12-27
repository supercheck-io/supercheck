import { expect, type BrowserContext, type Page } from '@playwright/test';
import { test } from '../../fixtures/access';

import { captureFixturePage } from '../../fixtures/checkpoint.fixture';
import { waitForHydration } from '../../utils/hydration';
import { firstRunForm, monitorNames, purgeCreatedItems, SIGN_UP_GATED, signUpFreshCreator, startChecking } from '../../utils/setup-test-data';

test.describe('Project setup creator flow @setup', SIGN_UP_GATED, () => {
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser, baseURL }) => {
    const creator = await signUpFreshCreator(browser, baseURL ?? '', 'creator');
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

  test('one form watches a website, shows its check, and the home page shows the next steps @critical', async () => {
    // Room for the minute before a slow check offers Continue.
    test.setTimeout(180_000);
    // Self-hosted: straight to the form, with no plan step and no question about trial emails.
    await expect(page).toHaveURL(/\/setup/);
    await expect(firstRunForm(page)).toBeVisible({ timeout: 30_000 });
    await expect(firstRunForm(page).getByRole('checkbox')).toHaveCount(0);
    await expect(firstRunForm(page).getByLabel('Email for alerts')).toHaveValue(/@example\.com$/);
    await startChecking(page, 'example.com');

    // How fast the result comes depends on the target's network; a slow one offers Continue after a minute.
    const watching = page.getByTestId('first-run-watching');
    const goOn = page.getByRole('button', { name: 'Continue', exact: true });
    await expect(watching.or(goOn)).toBeVisible({ timeout: 90_000 });
    if (!(await watching.isVisible())) await goOn.click();
    await expect(watching.getByTestId('how-it-works').getByRole('listitem')).toHaveCount(5);
    expect(await monitorNames(page.request)).toEqual(['example.com website']);

    await watching.getByRole('button', { name: 'Go to your Command Center' }).click();
    await expect(page).toHaveURL(/\/$/);
    const steps = page.getByTestId('next-steps');
    await expect(steps).toContainText('0 of 4 done', { timeout: 30_000 });
    await expect(page.getByTestId('watched-site')).toContainText('example.com website');
    await expect(page.getByTestId('explore-more').getByRole('link')).toHaveCount(7);

    // A step ticks from what really happened: publishing makes the page public.
    await steps.getByRole('button', { name: /Publish a status page/ }).click();
    await steps.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(steps).toContainText('Your status page is public.', { timeout: 30_000 });
    await expect(steps).toContainText('1 of 4 done');

    // The old link does not start setup again.
    await page.goto('/setup');
    await waitForHydration(page);
    await expect(page).toHaveURL(/\/$/, { timeout: 30_000 });
  });
});
