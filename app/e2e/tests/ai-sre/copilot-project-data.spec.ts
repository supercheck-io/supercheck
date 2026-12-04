import type { Locator, Page } from '@playwright/test';

import { expect, test } from '../../fixtures/roles.fixture';
import { ENV_GATED } from '../../reporters/priority-skip-reporter';
import { requireRbacUser } from '../../utils/env';
import { waitForHydration } from '../../utils/hydration';

// The page gates itself on plan/permission; a deployment that cannot use Copilot shows a card
// instead of the console, and this spec then reports an env-gated skip rather than a failure.
// SRE_ENABLED=false is not visible before a send, so only the page gates can be detected here.
const COPILOT_UNAVAILABLE =
  'Copilot is unavailable on this deployment (plan without Copilot)';
const COMPOSER_PLACEHOLDER = 'Describe a symptom or paste evidence...';

async function openCopilot(page: Page): Promise<Locator> {
  await page.goto('/copilot', { waitUntil: 'load' });
  await waitForHydration(page);

  const composer = page.getByPlaceholder(COMPOSER_PLACEHOLDER);
  // Only the plan gate is environmental; a project admin seeing a permission gate is a regression.
  const gate = page.getByText('Copilot needs a paid plan').first();
  await expect(composer.or(gate)).toBeVisible({ timeout: 30_000 });
  test.skip(await gate.isVisible(), COPILOT_UNAVAILABLE);

  await expect(composer).toBeEnabled({ timeout: 30_000 });
  return composer;
}

test.describe(
  'Copilot starter prompts and help @sre @critical',
  { annotation: { type: ENV_GATED, description: COPILOT_UNAVAILABLE } },
  () => {
    test.beforeAll(() => requireRbacUser('projectAdmin'));

    test('empty state offers the project starters and prefills one without sending', async ({
      projectAdminPage: page,
    }) => {
      const composer = await openCopilot(page);
      await page.getByRole('button', { name: 'New chat', exact: true }).click();

      const failing = page.getByRole('button', { name: 'What is failing right now?', exact: true });
      const incidents = page.getByRole('button', { name: 'Summarise open incidents', exact: true });
      await expect(failing).toBeVisible();
      await expect(incidents).toBeVisible();
      await expect(composer).toHaveValue('');

      await failing.click();
      const failingPrompt = await composer.inputValue();
      expect(failingPrompt.trim().length).toBeGreaterThan(0);

      await incidents.click();
      const incidentsPrompt = await composer.inputValue();
      expect(incidentsPrompt.trim().length).toBeGreaterThan(0);
      expect(incidentsPrompt).not.toBe(failingPrompt);

      // Prefilling is not sending: the thread stays empty until the user presses Send.
      await expect(page.getByLabel('User message')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
    });

    test('chat help answers the monitor question', async ({ projectAdminPage: page }) => {
      await openCopilot(page);

      await page.getByRole('button', { name: 'Open Copilot chat help', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Using Copilot chat' });
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByText('Which monitors are down, and since when?', { exact: true }),
      ).toBeVisible();

      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    });
  },
);
