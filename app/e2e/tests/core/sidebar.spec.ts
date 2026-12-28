import type { Locator, Page } from '@playwright/test';

import { expect, test } from '../../fixtures';
import { waitForHydration } from '../../utils/hydration';

// One representative destination per top-level group. Link labels are the stable contract:
// the groups themselves were renamed (Check/Respond/Communicate), the destinations were not.
const GROUP_DESTINATIONS: Array<{
  group: string;
  link: string;
  url: RegExp;
  ready: (page: Page) => Locator;
}> = [
  {
    group: 'Check',
    link: 'Monitors',
    url: /\/monitors$/,
    ready: (page) => page.getByRole('tab', { name: 'Monitors', exact: true }),
  },
  {
    group: 'Respond',
    link: 'Incidents',
    url: /\/incidents$/,
    ready: (page) => page.getByRole('heading', { name: 'Incidents', exact: true }),
  },
  {
    group: 'Communicate',
    link: 'Status Pages',
    url: /\/status-pages$/,
    ready: (page) => page.getByRole('heading', { name: 'Status Pages', exact: true }),
  },
  {
    group: 'Home',
    link: 'Command Center',
    url: /\/$/,
    ready: (page) => page.getByRole('heading', { name: 'Command Center', exact: true }),
  },
];

test.describe('Sidebar navigation @core @critical', () => {
  test('each group link (Command Center, Check, Respond, Communicate) opens its page', async ({ page }) => {
    await page.goto('/', { waitUntil: 'load' });
    await waitForHydration(page);

    for (const destination of GROUP_DESTINATIONS) {
      // A link's name gains its badge ("Incidents (1 open incident)") when other tests leave items open.
      const name = new RegExp(`^${destination.link}(?: \\(.*\\))?$`);
      await page.getByRole('link', { name }).first().click();
      await expect(page, `${destination.group} → ${destination.link}`).toHaveURL(destination.url);
      await expect(destination.ready(page)).toBeVisible();
    }
  });

  test('the desktop sidebar collapses to icons and expands again', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/', { waitUntil: 'load' });
    await waitForHydration(page);

    const sidebar = page.locator('[data-slot="sidebar"]');
    await expect(sidebar).toHaveAttribute('data-state', 'expanded');
    // The header trigger, not the hover rail at the sidebar edge.
    const toggle = page.locator('[data-slot="sidebar-trigger"]');

    await toggle.click();
    await expect(sidebar).toHaveAttribute('data-state', 'collapsed');
    await expect(sidebar).toHaveAttribute('data-collapsible', 'icon');

    await toggle.click();
    await expect(sidebar).toHaveAttribute('data-state', 'expanded');
  });

  test('the mobile sidebar opens from the header trigger and closes after navigating', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/', { waitUntil: 'load' });
    await waitForHydration(page);

    const toggle = page.locator('[data-slot="sidebar-trigger"]');
    await expect(toggle).toBeVisible();
    // The trigger can hydrate after the root flag; retry a tap that landed before its handler.
    await expect(async () => {
      if (!(await page.getByRole('dialog').isVisible())) await toggle.click();
      await expect(page.getByRole('dialog')).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });

    const sheet = page.getByRole('dialog');
    // The name gains a status badge ("Monitors (1 monitor down)") when other tests leave a monitor down.
    const monitorsLink = sheet.getByRole('link', { name: /^Monitors(?: \(.*\))?$/ });
    await expect(monitorsLink).toBeVisible();
    await monitorsLink.click();
    await expect(page).toHaveURL(/\/monitors$/);
    await expect(page.getByRole('tab', { name: 'Monitors', exact: true })).toBeVisible();

    // Choosing a link closes the sheet so the destination is not left covered.
    await expect(sheet).toBeHidden();
  });
});
