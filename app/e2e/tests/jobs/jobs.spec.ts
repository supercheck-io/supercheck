import { expect } from '@playwright/test';

import { test } from '../../fixtures';
import { createJob, createTest, deleteJob, deleteTest } from '../../utils/test-data';
import { waitForHydration } from '../../utils/hydration';

test.describe('Jobs UI lifecycle @jobs', () => {
  test('renders and opens the exact API-seeded job @critical @positive', async ({ projectAdminPage: page, cleanup }) => {
    const request = page.request;
    const created = await createJob(request, { name: `E2E UI job ${Date.now()}` });
    cleanup.add(`test ${created.createdTestId}`, async () => {
      if (created.createdTestId) await deleteTest(request, created.createdTestId);
    });
    cleanup.add(`job ${created.id}`, () => deleteJob(request, created.id));

    await page.goto('/jobs');
    await waitForHydration(page);
    await expect(page.getByRole('heading', { name: 'Jobs', exact: true })).toBeVisible();
    const row = page.getByRole('row').filter({ hasText: created.name });
    await expect(row).toHaveCount(1);
    // A row click opens the summary sheet on the list; Escape closes it.
    await row.getByText(created.name, { exact: true }).click();
    const summary = page.getByRole('dialog');
    await expect(summary).toBeVisible();
    await expect(summary.getByText(created.name, { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(summary).toBeHidden();

    // The row menu's Quick view opens the same sheet; "Open job details" goes to the job's page.
    await row.getByRole('button', { name: 'Open menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Quick view', exact: true }).click();
    await expect(summary).toBeVisible();
    await summary.getByRole('link', { name: /Open job details/ }).click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${created.id}$`));
    await expect(page.getByRole('heading', { level: 1, name: created.name })).toBeVisible();

    // The row menu's View details goes straight to the job's page.
    await page.goto('/jobs');
    await waitForHydration(page);
    await row.getByRole('button', { name: 'Open menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'View details', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${created.id}$`));
    await expect(page.getByRole('heading', { level: 1, name: created.name })).toBeVisible();

    const persisted = await request.get(`/api/jobs/${created.id}`);
    expect(persisted.status(), await persisted.text()).toBe(200);
    expect(await persisted.json()).toMatchObject({ id: created.id, name: created.name });
  });

  test('shows both supported job creation choices @high @positive', async ({ projectAdminPage: page }) => {
    await page.goto('/jobs/create');
    await expect(page).toHaveURL(/\/jobs\/create$/);
    await expect(page.getByRole('button', { name: /^Playwright Job / })).toBeVisible();
    await expect(page.getByRole('button', { name: /^k6 Performance Job / })).toBeVisible();
  });

  test('creates a job with a chosen test through the wizard @critical @positive', async ({ projectAdminPage: page, cleanup }) => {
    const request = page.request;
    const seed = await createTest(request, { title: `E2E wizard test ${Date.now()}`, type: 'browser' });
    cleanup.add(`test ${seed.id}`, () => deleteTest(request, seed.id));
    const name = `E2E wizard job ${Date.now()}`;

    await page.goto('/jobs/create');
    await waitForHydration(page);
    await page.getByRole('button', { name: /^Playwright Job / }).click();
    await page.getByPlaceholder('Enter job name').fill(name);
    await page.getByPlaceholder('Enter job description').fill('Created by the wizard test');
    const next = page.getByRole('button', { name: 'Next: alert settings', exact: true });
    // A job without a test cannot go on.
    await next.click();
  await expect(next).toBeVisible();
    await page.getByRole('button', { name: 'Select tests', exact: true }).click();
    const picker = page.getByRole('dialog');
    await picker.getByRole('textbox', { name: 'Search tests' }).fill(seed.title);
    await picker.getByRole('checkbox', { name: `Select ${seed.title}`, exact: true }).click();
    await picker.getByRole('button', { name: 'Add selected tests', exact: true }).click();
    await expect(picker).toBeHidden();
    await next.click();
    await expect(page.getByRole('heading', { name: /^Alert settings/ })).toBeVisible();
    await page.getByRole('button', { name: 'Create job', exact: true }).click();

    await expect(page).toHaveURL(/\/jobs$/);
    const row = page.getByRole('row').filter({ hasText: name });
    await expect(row).toHaveCount(1);
    let created: { id: string; tests?: Array<{ id: string }> } | undefined;
    await expect
      .poll(async () => {
        const body = (await (await request.get('/api/jobs', { params: { search: name } })).json()) as { data: Array<{ id: string; name: string; tests?: Array<{ id: string }> }> };
        created = body.data.find((job) => job.name === name);
        return created?.id;
      })
      .toEqual(expect.any(String));
    cleanup.add(`job ${created?.id}`, () => deleteJob(request, created?.id as string));
    const detail = (await (await request.get(`/api/jobs/${created?.id}`)).json()) as { tests: Array<{ id: string }> };
    expect(detail.tests.map((entry) => entry.id)).toEqual([seed.id]);
  });

  test.describe('from a new test to a schedule', () => {
    test.use({ timezoneId: 'Asia/Kolkata' });

    test('puts a saved test on a daily schedule with two presses and no typing @high @positive', async ({ projectAdminPage: page, cleanup }) => {
      const request = page.request;
      const saved = await createTest(request, { title: `E2E saved test ${Date.now()}`, type: 'browser' });
      cleanup.add(`test ${saved.id}`, () => deleteTest(request, saved.id));

      // Where saving a new test ends.
      await page.goto(`/tests?saved=${saved.id}`);
      await waitForHydration(page);
      const note = page.getByRole('region', { name: 'Saved test' });
      await expect(note).toContainText(saved.title);
      await expect(note).toContainText('It runs only when someone presses Run.');
      await note.getByRole('link', { name: 'Run it on a schedule', exact: true }).click();

      await expect(page.getByLabel('Title')).toHaveValue(`${saved.title}, daily`);
      await expect(page.getByTestId('schedule-in-words')).toContainText('Every day at 9:30 AM your time (India), which is 4:00 AM UTC.');
      await expect(page.getByTestId('when-it-fails')).toContainText('incident');
      await page.getByRole('button', { name: 'Create job', exact: true }).click();
      await expect(page).toHaveURL(/\/jobs$/);

      const find = async () => {
        const body = (await (await request.get('/api/jobs', { params: { search: saved.title } })).json()) as { data: Array<{ id: string; name: string }> };
        return body.data.find((job) => job.name === `${saved.title}, daily`)?.id;
      };
      await expect.poll(find).toEqual(expect.any(String));
      const id = (await find()) as string;
      cleanup.add(`job ${id}`, () => deleteJob(request, id));
      expect(await (await request.get(`/api/jobs/${id}`)).json()).toMatchObject({
        cronSchedule: '0 4 * * *',
        alertConfig: { enabled: true, alertOnFailure: true },
        tests: [{ id: saved.id }],
      });
    });

    test('opens an empty form for a test that is not in the project @high @negative', async ({ projectAdminPage: page }) => {
      await page.goto('/jobs/create/playwright?test=01900000-0000-7000-8000-000000000000');
      await waitForHydration(page);
      await expect(page.getByText('That test is not in this project')).toBeVisible();
      await expect(page.getByLabel('Title')).toHaveValue('');
      await expect(page.getByText('No tests selected')).toBeVisible();
    });
  });

  test('cancels deletion of the exact job and leaves it persisted @high @positive', async ({ projectAdminPage: page, cleanup }) => {
    const request = page.request;
    const created = await createJob(request, { name: `E2E cancel-delete job ${Date.now()}` });
    cleanup.add(`test ${created.createdTestId}`, async () => {
      if (created.createdTestId) await deleteTest(request, created.createdTestId);
    });
    cleanup.add(`job ${created.id}`, () => deleteJob(request, created.id));
    await page.goto('/jobs');
    await waitForHydration(page);
    const row = page.getByRole('row').filter({ hasText: created.name });
    await expect(row).toHaveCount(1);
    await row.getByRole('button', { name: 'Open menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden();
    // Clicks in the menu and dialog must not reach the row and open the job.
    await expect(page).toHaveURL(/\/jobs$/);
    await expect(page.getByRole('dialog')).toBeHidden();
    const persisted = await request.get(`/api/jobs/${created.id}`);
    expect(persisted.status()).toBe(200);
  });
});
