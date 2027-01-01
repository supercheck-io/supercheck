import { expect, type APIRequestContext, type Page } from '@playwright/test';

import type { CleanupRegistry } from '../fixtures';
import { deleteStatusPage } from './test-data';

export type SeededStatusPage = {
  id: string;
  name: string;
  headline: string;
  status: string;
};

export async function createStatusPageThroughUi(
  page: Page,
  request: APIRequestContext,
  cleanup: CleanupRegistry,
  // The screenshot tour passes a fixed suffix so its frames are identical between runs.
  suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
): Promise<SeededStatusPage> {
  const name = `E2E Status Page ${suffix}`;
  const headline = `Public headline ${suffix}`;

  await page.goto('/status-pages');
  await page.getByTestId('create-status-page-button').click();

  const dialog = page.getByRole('dialog', { name: /create status page/i });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Title *').fill(name);
  await dialog.getByLabel('Public Headline').fill(headline);
  await dialog
    .getByLabel('Description')
    .fill('Created by the isolated Playwright regression suite');
  await dialog
    .getByRole('button', { name: 'Create Status Page', exact: true })
    .click();

  await expect(dialog).toBeHidden();
  let created: SeededStatusPage | undefined;
  await expect
    .poll(async () => {
      const response = await request.get('/api/status-pages', {
        params: { page: '1', limit: '100' },
      });
      expect(response.status()).toBe(200);
      const body = (await response.json()) as {
        data: Array<SeededStatusPage>;
      };
      created = body.data.find((statusPage) => statusPage.name === name);
      return created;
    })
    .toEqual(
      expect.objectContaining({
        id: expect.any(String),
        name,
        headline,
        status: 'draft',
      }),
    );

  if (!created) {
    throw new Error(`Created status page ${name} was not returned by the API`);
  }
  const createdStatusPage = created;
  cleanup.add(`status page ${createdStatusPage.id}`, () =>
    deleteStatusPage(request, createdStatusPage.id),
  );

  // Keep this UI assertion after cleanup registration so a rendering
  // regression cannot leak another disposable status page.
  // A new page opens on its components.
  await expect(page).toHaveURL(new RegExp(`/status-pages/${createdStatusPage.id}\\?tab=components$`));
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Components', exact: true })).toHaveAttribute('aria-selected', 'true');

  expect(createdStatusPage).toEqual(
    expect.objectContaining({
      id: expect.any(String),
      name,
      headline,
      status: 'draft',
    }),
  );
  return createdStatusPage;
}
