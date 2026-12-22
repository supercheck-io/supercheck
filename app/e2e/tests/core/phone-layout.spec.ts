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

  test('a status page card keeps its actions on a 390px screen @critical', async ({ page, request, cleanup }) => {
    await createStatusPageThroughUi(page, request, cleanup);
    expect(await pastTheRightEdge(page)).toEqual([]);
  });
});
