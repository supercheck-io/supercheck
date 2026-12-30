import type { Page } from '@playwright/test';

/**
 * Text and controls that reach past the right edge of the screen. The page scrolls inside <main>, so the document
 * width alone misses them. Content inside its own sideways scroller, such as a table card, is meant to run past it.
 */
export async function pastTheRightEdge(page: Page): Promise<string[]> {
  return page.locator('main').first().evaluate((main) => {
    const scrollsSideways = (el: Element) => el.closest('[data-slot="table-container"], .overflow-x-auto') !== null;
    return Array.from(main.querySelectorAll('button, a, input, h1, h2, h3, [data-slot="card"]'))
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 1 && box.height > 1 && box.right > window.innerWidth + 1 && !scrollsSideways(el);
      })
      .map((el) => `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}" ends at ${Math.round(el.getBoundingClientRect().right)}px`);
  });
}
