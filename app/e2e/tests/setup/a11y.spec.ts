import { expect, type BrowserContext, type Page } from '@playwright/test';
import { test } from '../../fixtures/access';

import { captureFixturePage } from '../../fixtures/checkpoint.fixture';
import { waitForHydration } from '../../utils/hydration';
import { firstRunForm, purgeCreatedItems, SIGN_UP_GATED, signUpFreshCreator } from '../../utils/setup-test-data';

// @axe-core/playwright is not a dependency of this suite, so this covers what Playwright can check
// directly: labels, keyboard order, focus on an error, dark mode and no sideways scroll at 320px.
async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test.describe('Project setup accessibility @setup', SIGN_UP_GATED, () => {
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser, baseURL }) => {
    const creator = await signUpFreshCreator(browser, baseURL ?? '', 'a11y');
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

  test('320px dark mode: the form and the next steps work by keyboard and never scroll sideways @critical', async () => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/setup');
    const form = firstRunForm(page);
    await expect(form).toBeVisible({ timeout: 30_000 });
    await waitForHydration(page);
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true);
    await expectNoHorizontalScroll(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);

    const address = form.getByLabel('Website address');
    await address.focus();
    await page.keyboard.press('Tab');
    await expect(form.getByLabel('Email for alerts')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(form.getByRole('button', { name: 'Start checking' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(address).toBeFocused();
    await expect(address).toHaveAccessibleDescription('Enter the address of your website.');

    await form.getByRole('button', { name: "I don't have a website to check yet" }).click();
    const steps = page.getByTestId('next-steps');
    await expect(steps).toBeVisible({ timeout: 30_000 });
    await expectNoHorizontalScroll(page);
    const invite = steps.getByRole('button', { name: /Invite your team/ });
    await invite.focus();
    await page.keyboard.press('Enter');
    await expect(invite).toHaveAttribute('aria-expanded', 'true');
    await expectNoHorizontalScroll(page);
  });
});
