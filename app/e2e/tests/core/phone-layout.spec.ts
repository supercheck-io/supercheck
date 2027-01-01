import { test, expect } from '../../fixtures';
import { waitForHydration } from '../../utils/hydration';
import { pastTheRightEdge } from '../../utils/layout';
import { createStatusPageThroughUi } from '../../utils/status-page-test-data';

test.describe('Phone layout @core @ui', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test('the Command Center and the requirement form stay inside a 390px screen @critical', async ({ page }) => {
    await page.goto('/');
    await waitForHydration(page);
    await expect(page.getByTestId('top-line')).toBeVisible();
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
    await expectDialogOnScreen('Select tests');

    await page.goto('/org-admin?tab=members');
    await waitForHydration(page);
    await page.getByRole('button', { name: 'Invite member', exact: true }).click();
    const invite = await expectDialogOnScreen('Invite member');
    await invite.getByRole('button', { name: 'Send invitation' }).scrollIntoViewIfNeeded();
    await expect(invite.getByRole('button', { name: 'Send invitation' })).toBeInViewport();
  });

  test('a status page card keeps its actions on a 390px screen @critical', async ({ page, request, cleanup }) => {
    const created = await createStatusPageThroughUi(page, request, cleanup);
    await page.goto('/status-pages');
    await expect(page.getByText(created.name, { exact: true })).toBeVisible();
    expect(await pastTheRightEdge(page)).toEqual([]);
  });
});
