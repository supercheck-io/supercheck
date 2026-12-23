import type { Page } from '@playwright/test';

import { test, expect } from '../../fixtures';
import { waitForHydration } from '../../utils/hydration';
import { createStatusPageThroughUi } from '../../utils/status-page-test-data';

/**
 * Text and controls that reach past the right edge of the screen. The page scrolls inside <main>, so the document
 * width alone misses them. Content inside its own sideways scroller, such as a table card, is meant to run past it.
 */
async function pastTheRightEdge(page: Page): Promise<string[]> {
  return page.locator('main').first().evaluate((main) => {
    const scrollsSideways = (el: Element) => el.closest('[data-slot="table-container"], .overflow-x-auto') !== null;
    return [...main.querySelectorAll('button, a, input, h1, h2, h3, [data-slot="card"]')]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 1 && box.height > 1 && box.right > window.innerWidth + 1 && !scrollsSideways(el);
      })
      .map((el) => `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}" ends at ${Math.round(el.getBoundingClientRect().right)}px`);
  });
}

test.describe('Phone layout @core @ui', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test('the dashboard and the requirement form stay inside a 390px screen @critical', async ({ page }) => {
    await page.goto('/');
    await waitForHydration(page);
    await expect(page.getByTestId('metric-requirements')).toBeVisible();
    expect(await pastTheRightEdge(page)).toEqual([]);

    await page.goto('/requirements/new');
    await waitForHydration(page);
    await expect(page.getByRole('button', { name: 'Link Tests' })).toBeVisible();
    expect(await pastTheRightEdge(page)).toEqual([]);
  });

  test('wide and tall dialogs fit a small phone and scroll inside it @critical', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 667 });
    const expectDialogOnScreen = async (name: string) => {
      const dialog = page.getByRole('dialog', { name });
      await expect(dialog).toBeVisible();
      await expect
        .poll(() =>
          dialog.evaluate((el) => {
            const box = el.getBoundingClientRect();
            return box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight;
          }),
        )
        .toBe(true);
      return dialog;
    };

    await page.goto('/requirements/new');
    await waitForHydration(page);
    await page.getByRole('button', { name: 'Link Tests' }).click();
    await expectDialogOnScreen('Select Tests');

    await page.goto('/org-admin?tab=members');
    await waitForHydration(page);
    await page.getByRole('button', { name: 'Invite Member', exact: true }).click();
    const invite = await expectDialogOnScreen('Invite Member');
    await invite.getByRole('button', { name: 'Send Invitation' }).scrollIntoViewIfNeeded();
    await expect(invite.getByRole('button', { name: 'Send Invitation' })).toBeInViewport();
  });

  test('a status page card keeps its actions on a 390px screen @critical', async ({ page, request, cleanup }) => {
    await createStatusPageThroughUi(page, request, cleanup);
    expect(await pastTheRightEdge(page)).toEqual([]);
  });
});
