import { expect, type Page } from '@playwright/test';

import { test } from '../../fixtures';
import { hasRbacUser } from '../../utils/env';

/** The shared project is in use, so setup is over for everyone: old links must lead to the dashboard. */
async function expectDashboard(page: Page): Promise<void> {
  // A seeded account has only just joined, so it gets the first screen once. A long-standing one never does.
  await page.goto('/setup/welcome');
  const skip = page.getByTestId('member-screen').getByRole('button', { name: 'Skip' });
  await expect(async () => {
    if (await skip.isVisible()) await skip.click();
    await expect(page).toHaveURL(/\/$/, { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  for (const link of ['/setup', '/setup/welcome', '/setup/welcome?change=1']) {
    await page.goto(link);
    await expect(page).toHaveURL(/\/$/, { timeout: 30_000 });
    await expect(page.getByTestId('first-run-form')).toHaveCount(0);
    await expect(page.getByTestId('member-screen')).toHaveCount(0);
  }
}

test.describe('Project setup invited members @setup', () => {
  test('a viewer goes to the dashboard @critical', async ({ viewerPage: page }) => {
    test.skip(!hasRbacUser('viewer'), 'E2E viewer credentials are not configured');
    await expectDashboard(page);
  });

  test('an editor goes to the dashboard @critical', async ({ editorPage: page }) => {
    test.skip(!hasRbacUser('editor'), 'E2E editor credentials are not configured');
    await expectDashboard(page);
  });
});
