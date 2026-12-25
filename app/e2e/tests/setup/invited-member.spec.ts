import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

import { test } from '../../fixtures';
import { hasRbacUser } from '../../utils/env';
import { waitForHydration } from '../../utils/hydration';

/**
 * Opens /setup as an invited member. A member who has not answered the persona question yet is
 * sent to /setup/welcome, which offers the persona only (never the wizard); answering (Skip)
 * marks it seen, so later runs go straight to the checklist, or for an editor who has started setup
 * to the wizard.
 */
async function openSetup(page: Page): Promise<void> {
  await page.goto('/setup');
  await waitForHydration(page);
  const welcome = page.getByTestId('setup-welcome');
  const setup = page.getByTestId('setup-checklist-view').or(page.getByTestId('setup-wizard'));
  await expect(welcome.or(setup)).toBeVisible({ timeout: 30_000 });
  if (await welcome.isVisible()) {
    await expect(page).toHaveURL(/\/setup\/welcome/);
    await expect(welcome.getByRole("radio")).toHaveCount(5); // four personas + Default
    await expect(welcome.getByRole('button', { name: 'Go to dashboard' })).toBeVisible();
    await expect(page.getByTestId('setup-wizard')).toHaveCount(0);
    await welcome.getByRole('button', { name: 'Skip' }).click();
    await expect(page).toHaveURL(/\/$/);
    // Let the dashboard settle so no client navigation of the welcome page is still in flight.
    await waitForHydration(page);
    await page.goto('/setup');
    await waitForHydration(page);
    await expect(page).toHaveURL(/\/setup$/);
  }
  await expect(setup).toBeVisible({ timeout: 30_000 });
}

test.describe('Project setup invited members @setup', () => {
  test('a viewer gets a read-only checklist and never the wizard @critical', async ({ viewerPage: page }) => {
    test.skip(!hasRbacUser('viewer'), 'E2E viewer credentials are not configured');
    await openSetup(page);

    await expect(page.getByText('You have view access. A project admin can finish setup.')).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Start setup|Continue|Hide guide|Run setup again)$/ })).toHaveCount(0);
    await expect(page.getByTestId('setup-wizard')).toHaveCount(0);
    await expect(page.getByTestId('setup-checklist')).toBeVisible();
    await expect(page.getByTestId('checklist-item-monitors')).toBeVisible();
    // The shared project already has data, so the top-bar Setup guide only appears once setup is in progress.
  });

  test('an editor sees the repeat-until-ack card disabled with "Ask a project admin" @critical', async ({ editorPage: page }) => {
    test.skip(!hasRbacUser('editor'), 'E2E editor credentials are not configured');
    await openSetup(page);

    const wizard = page.getByTestId('setup-wizard');
    if (!(await wizard.isVisible())) await page.getByRole('button', { name: /^(Start setup|Continue)$/ }).click();
    await expect(wizard).toBeVisible();
    await wizard.getByTestId('setup-step-alerts').click();
    await expect(wizard.getByTestId('setup-step-alerts')).toHaveAttribute('aria-current', 'step');

    const card = wizard.getByTestId('setup-card-repeat');
    await expect(card).toBeVisible();
    await expect(card).toContainText('Ask a project admin');
    await expect(card.getByRole('switch')).toBeDisabled();
  });
});
