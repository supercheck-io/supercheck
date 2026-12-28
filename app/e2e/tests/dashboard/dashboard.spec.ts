import { expect } from '@playwright/test';

import { test } from '../../fixtures';
import { createJob, createMonitor, deleteJob, deleteMonitor, deleteTest } from '../../utils/test-data';

test.describe('Dashboard contracts @dashboard', () => {
  test('API totals include the seeded resources, and the Command Center shows the project @critical @positive', async ({ projectAdminPage, cleanup }) => {
    const page = projectAdminPage;
    const request = projectAdminPage.request;
    const monitor = await createMonitor(request, { name: `E2E dashboard monitor ${Date.now()}` });
    cleanup.add(`monitor ${monitor.id}`, () => deleteMonitor(request, monitor.id));
    const job = await createJob(request, { name: `E2E dashboard job ${Date.now()}` });
    cleanup.add(`test ${job.createdTestId}`, async () => {
      if (job.createdTestId) await deleteTest(request, job.createdTestId);
    });
    cleanup.add(`job ${job.id}`, () => deleteJob(request, job.id));

    const response = await request.get('/api/dashboard');
    expect(response.status(), await response.text()).toBe(200);
    expect(response.headers()['cache-control']).toBe('no-store, no-cache, must-revalidate');
    const dashboard = await response.json() as {
      tests: { total: number };
      jobs: { total: number; active: number; scheduled: number };
      monitors: { total: number; active: number; up: number; down: number; paused: number; pending: number; maintenance: number; error: number };
      queue: { running: number; queued: number };
      system: { healthy: boolean; issues: unknown[]; timestamp: string };
    };
    expect(dashboard.tests.total).toBeGreaterThanOrEqual(1);
    expect(dashboard.jobs.total).toBeGreaterThanOrEqual(1);
    expect(dashboard.monitors.total).toBeGreaterThanOrEqual(1);
    expect(dashboard.jobs.scheduled).toEqual(expect.any(Number));
    expect(dashboard.monitors).toEqual(expect.objectContaining({
      paused: expect.any(Number), pending: expect.any(Number), maintenance: expect.any(Number), error: expect.any(Number),
    }));
    expect(dashboard.queue).toEqual(expect.objectContaining({ running: expect.any(Number), queued: expect.any(Number) }));
    expect(Number.isNaN(Date.parse(dashboard.system.timestamp))).toBe(false);

    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Command Center' })).toBeVisible();
    // What the line says depends on what other tests leave open, so only its presence is checked.
    await expect(page.getByTestId('top-line')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('what-we-watch')).toBeVisible();
    await expect(page.getByText(/^Updated /)).toBeVisible();
    const live = await request.get('/api/command-center');
    expect(live.status(), await live.text()).toBe(200);
    const home = await live.json() as { monitors: { data: { counts: Record<string, number> } } };
    expect(Object.values(home.monitors.data.counts).reduce((sum, count) => sum + count, 0)).toBeGreaterThanOrEqual(1);
  });
});

test.describe('Dashboard authentication @dashboard @security', () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  test('rejects the API and redirects the page @critical @security @negative', async ({ page, request }) => {
    const response = await request.get('/api/dashboard');
    expect(response.status()).toBe(401);
    expect((await request.get('/api/command-center')).status()).toBe(401);
    expect(await response.json()).toMatchObject({ error: expect.any(String) });
    await page.goto('/');
    await expect(page).toHaveURL(/\/sign-in(?:\?|$)/);
  });
});

test.describe('Runs analytics views @runs @dashboard', () => {
  test('tabs are URL-synced and host the moved analytics @positive', async ({ projectAdminPage }) => {
    const page = projectAdminPage;

    await page.goto('/runs');
    await expect(page.getByRole('tab', { name: 'All runs' })).toHaveAttribute('data-state', 'active');

    await page.getByRole('tab', { name: /Performance \(k6\)/ }).click();
    await expect(page).toHaveURL(/\/runs\?view=k6$/);
    await expect(page.getByRole('tab', { name: /Performance \(k6\)/ })).toHaveAttribute('data-state', 'active');

    await page.getByRole('tab', { name: /Browser \(Playwright\)/ }).click();
    await expect(page).toHaveURL(/\/runs\?view=playwright$/);

    // Deep link restores the selected view
    await page.goto('/runs?view=k6');
    await expect(page.getByRole('tab', { name: /Performance \(k6\)/ })).toHaveAttribute('data-state', 'active');

    await page.getByRole('tab', { name: 'All runs' }).click();
    await expect(page).toHaveURL(/\/runs$/);
  });
});
