/**
 * On-call screens. Nothing here opens an incident or sends a test page, and no policy is linked to a project or a
 * service, so nothing can page anyone. A policy with a schedule step can send the owner account, the only person in
 * it, one shift notice. Schedules need an organization owner or admin.
 */
import type { APIRequestContext, Page } from '@playwright/test';

import { expect, test, type CleanupRegistry } from '../../fixtures';
import { waitForHydration } from '../../utils/hydration';
import { pastTheRightEdge } from '../../utils/layout';

type Person = { id: string; name: string };
type Named = { id: string; name: string };
type Schedule = Named & { onCallNow: { person: Person } | null; covers: Array<{ id: string; person: Person; startsAt: string; endsAt: string }> };
type Policy = Named & { repeatCount: number; wholeProject: boolean; steps: Array<{ targetType: string; targetId: string }> };

async function json<T>(request: APIRequestContext, path: string): Promise<T> {
  const response = await request.get(path);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as T;
}

const me = async (request: APIRequestContext) => (await json<{ user: Person }>(request, '/api/auth/get-session')).user;
const schedules = async (request: APIRequestContext) => (await json<{ schedules: Schedule[] }>(request, '/api/on-call/schedules')).schedules;
const policies = async (request: APIRequestContext) => (await json<{ policies: Policy[] }>(request, '/api/on-call/policies')).policies;
const schedule = async (request: APIRequestContext, id: string) => (await json<{ schedule: Schedule }>(request, `/api/on-call/schedules/${id}`)).schedule;

async function remove(request: APIRequestContext, path: string) {
  const response = await request.delete(path);
  if (!response.ok() && response.status() !== 404) throw new Error(`DELETE ${path}: ${response.status()} ${await response.text()}`);
}

/**
 * For records the UI creates: found by name, so they go even when the test fails halfway. Register schedules before
 * policies: cleanup runs backwards, and a schedule a policy uses cannot be deleted.
 */
function removeByName(cleanup: CleanupRegistry, request: APIRequestContext, kind: 'schedules' | 'policies', names: string[]) {
  cleanup.add(`${kind} ${names[0]}`, async () => {
    const list: Named[] = kind === 'schedules' ? await schedules(request) : await policies(request);
    for (const item of list.filter(({ name }) => names.includes(name))) await remove(request, `/api/on-call/${kind}/${item.id}`);
  });
}

async function seedSchedule(request: APIRequestContext, cleanup: CleanupRegistry, memberId: string) {
  const name = `E2E oc schedule ${Date.now()}`;
  removeByName(cleanup, request, 'schedules', [name]);
  const response = await request.post('/api/on-call/schedules', {
    data: { name, rotation: 'weekly', handoffTime: '09:00', handoffWeekday: 1, timezone: 'UTC', memberIds: [memberId] },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { schedule: Schedule }).schedule;
}

/** Tomorrow to the day after, at noon UTC: what a datetime-local input takes for a schedule in UTC. */
function coverTimes() {
  const [from, until] = [1, 2].map((days) => `${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)}T12:00`);
  return { from: from!, until: until! };
}

async function open(page: Page, path: string) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await waitForHydration(page);
}

/** The buttons of the schedule page header. "Add cover" is also in the day panel. */
const headerActions = (page: Page) => page.locator('div:has(> a[aria-label="Back to schedules"])');

async function openCoverDialog(page: Page, person: string) {
  await headerActions(page).getByRole('button', { name: 'Add cover', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add cover' });
  await dialog.getByRole('combobox', { name: 'Who covers' }).click();
  // The name may be followed by "(you)" or ", email only".
  await page.getByRole('option').filter({ hasText: person }).click();
  return dialog;
}

test.describe('On-call @on-call', () => {
  test('a schedule is created, shows who is on call, is renamed and deleted @critical', async ({ orgOwnerPage: page, cleanup }) => {
    const owner = await me(page.request);
    const name = `E2E oc schedule ${Date.now()}`;
    const renamed = `${name} renamed`;
    removeByName(cleanup, page.request, 'schedules', [name, renamed]);

    await open(page, '/on-call?tab=schedules');
    await page.getByRole('button', { name: 'New schedule' }).click();
    const form = page.getByRole('dialog', { name: 'New schedule' });
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByRole('combobox', { name: 'People, in order' }).click();
    await page.getByRole('option', { name: owner.name, exact: true }).click();
    await form.getByRole('button', { name: 'Create schedule' }).click();

    await expect(page).toHaveURL(/\/on-call\/schedules\/[0-9a-f-]{36}$/);
    const id = new URL(page.url()).pathname.split('/').at(-1)!;
    await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
    await expect(page.locator('section[aria-labelledby="oc-now"]').getByText('You', { exact: true })).toBeVisible();
    expect((await schedule(page.request, id)).onCallNow?.person.id).toBe(owner.id);

    await headerActions(page).getByRole('button', { name: 'Edit', exact: true }).click();
    const edit = page.getByRole('dialog', { name: 'Edit schedule' });
    await edit.getByLabel('Name', { exact: true }).fill(renamed);
    await edit.getByRole('button', { name: 'Save changes' }).click();
    await expect(edit).toBeHidden();
    await expect(page.getByRole('heading', { level: 1, name: renamed, exact: true })).toBeVisible();
    expect((await schedule(page.request, id)).name).toBe(renamed);

    await headerActions(page).getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('alertdialog', { name: `Delete “${renamed}”?` }).getByRole('button', { name: 'Delete schedule' }).click();
    await expect(page).toHaveURL(/\/on-call$/);
    expect((await page.request.get(`/api/on-call/schedules/${id}`)).status()).toBe(404);
  });

  test('cover for a time range shows on the schedule and is removed @critical', async ({ orgOwnerPage: page, editorPage, cleanup }) => {
    // No policy uses this schedule, so nobody is told about the cover.
    const editor = await me(editorPage.request);
    const created = await seedSchedule(page.request, cleanup, (await me(page.request)).id);
    const { from, until } = coverTimes();

    await open(page, `/on-call/schedules/${created.id}`);
    const dialog = await openCoverDialog(page, editor.name);
    await dialog.getByLabel('From', { exact: true }).fill(from);
    await dialog.getByLabel('Until', { exact: true }).fill(until);
    await dialog.getByRole('button', { name: 'Add cover' }).click();
    await expect(dialog).toBeHidden();

    const covers = page.locator('section[aria-labelledby="oc-cover"]');
    await expect(covers.getByRole('listitem')).toHaveCount(1);
    await expect(covers.getByRole('listitem')).toContainText(editor.name);
    const [cover] = (await schedule(page.request, created.id)).covers;
    expect(cover).toMatchObject({ person: { id: editor.id }, startsAt: `${from}:00.000Z`, endsAt: `${until}:00.000Z` });

    await covers.getByRole('button', { name: `Remove cover by ${editor.name}` }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove cover' }).click();
    await expect(covers).toHaveCount(0);
    expect((await schedule(page.request, created.id)).covers).toEqual([]);
  });

  test('an escalation policy uses a schedule, is edited, and keeps the schedule from being deleted @critical', async ({ orgOwnerPage: page, cleanup }) => {
    // The owner is the only person in the rotation: linking it to a policy may send them a shift notice.
    const created = await seedSchedule(page.request, cleanup, (await me(page.request)).id);
    const name = `E2E oc policy ${Date.now()}`;
    const renamed = `${name} renamed`;
    removeByName(cleanup, page.request, 'policies', [name, renamed]);

    await open(page, '/on-call?tab=policies');
    await page.getByRole('button', { name: 'New policy' }).click();
    const form = page.getByRole('dialog', { name: 'New escalation policy' });
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByRole('combobox', { name: 'Who step 1 pages' }).click();
    await page.getByRole('option', { name: created.name, exact: true }).click();
    // Never for the whole project: incidents that other tests open would page through it.
    await form.getByRole('button', { name: 'Used for' }).click();
    await page.getByRole('checkbox', { name: 'Whole project' }).uncheck();
    await page.keyboard.press('Escape');
    await expect(form.getByRole('button', { name: 'Used for' })).toHaveText('Nothing yet');
    await form.getByRole('button', { name: 'Create policy' }).click();
    await expect(form).toBeHidden();
    await expect(page.getByRole('list', { name: `Steps of ${name}` })).toContainText(created.name);
    const saved = (await policies(page.request)).find((policy) => policy.name === name);
    expect(saved).toMatchObject({ wholeProject: false, repeatCount: 1, steps: [{ targetType: 'schedule', targetId: created.id }] });

    await page.getByRole('button', { name: `Actions for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit escalation policy' });
    await edit.getByLabel('Name', { exact: true }).fill(renamed);
    await edit.getByRole('combobox', { name: 'Repeat all steps' }).click();
    await page.getByRole('option', { name: 'Repeat all steps 2 times' }).click();
    await edit.getByRole('button', { name: 'Save changes' }).click();
    await expect(edit).toBeHidden();
    await expect(page.getByRole('list', { name: `Steps of ${renamed}` })).toContainText('Repeat 2 times');
    expect((await policies(page.request)).find((policy) => policy.id === saved!.id)).toMatchObject({ name: renamed, repeatCount: 2, wholeProject: false });

    await open(page, `/on-call/schedules/${created.id}`);
    await headerActions(page).getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete schedule' }).click();
    await expect(page.getByText(`The escalation policy "${renamed}" in`)).toContainText('uses this schedule. Remove it there first.');
    await expect(page).toHaveURL(new RegExp(`/on-call/schedules/${created.id}$`));
    expect((await schedule(page.request, created.id)).name).toBe(created.name);
  });

  test('an empty name and an end before the start are refused with a message @critical', async ({ orgOwnerPage: page, cleanup }) => {
    const owner = await me(page.request);
    const created = await seedSchedule(page.request, cleanup, owner.id);

    await open(page, '/on-call?tab=schedules');
    await page.getByRole('button', { name: 'New schedule' }).click();
    const form = page.getByRole('dialog', { name: 'New schedule' });
    await form.getByLabel('Name', { exact: true }).fill('   ');
    await expect(form.getByText('Add a name.')).toBeVisible();
    await expect(form.getByRole('button', { name: 'Create schedule' })).toBeDisabled();

    await open(page, '/on-call?tab=policies');
    await page.getByRole('button', { name: 'New policy' }).click();
    const policy = page.getByRole('dialog', { name: 'New escalation policy' });
    await expect(policy.getByText('Add a name.')).toBeVisible();
    await expect(policy.getByRole('button', { name: 'Create policy' })).toBeDisabled();

    await open(page, `/on-call/schedules/${created.id}`);
    const cover = await openCoverDialog(page, owner.name);
    const { from, until } = coverTimes();
    await cover.getByLabel('From', { exact: true }).fill(until);
    await cover.getByLabel('Until', { exact: true }).fill(from);
    await expect(cover.getByText('The end must be after the start.')).toBeVisible();
    await expect(cover.getByRole('button', { name: 'Add cover' })).toBeDisabled();

    // The server refuses the same, for a client that does not check.
    const unnamed = await page.request.patch(`/api/on-call/schedules/${created.id}`, { data: { name: '' } });
    expect(unnamed.status()).toBe(400);
    expect(await unnamed.json()).toMatchObject({ error: 'Name is required' });
    const backwards = await page.request.post(`/api/on-call/schedules/${created.id}/covers`, { data: { userId: owner.id, startsAt: `${until}:00Z`, endsAt: `${from}:00Z` } });
    expect(backwards.status(), await backwards.text()).toBe(400);
    expect(await schedule(page.request, created.id)).toMatchObject({ name: created.name, covers: [] });
  });

  test('a viewer sees schedules and policies without any control that changes them @critical', async ({ orgOwnerPage, viewerPage: page, cleanup }) => {
    const current = async (request: APIRequestContext) => (await json<{ currentProject: { id: string } }>(request, '/api/projects')).currentProject.id;
    // Policies belong to a project: the viewer looks at the owner's.
    const [ownerProject, viewerProject] = [await current(orgOwnerPage.request), await current(page.request)];
    const switchTo = async (projectId: string) => {
      const response = await page.request.post('/api/projects/switch', { data: { projectId } });
      expect(response.status(), await response.text()).toBe(200);
    };
    if (viewerProject !== ownerProject) {
      cleanup.add('restore the viewer project', () => switchTo(viewerProject));
      await switchTo(ownerProject);
    }

    const owner = await me(orgOwnerPage.request);
    const created = await seedSchedule(orgOwnerPage.request, cleanup, owner.id);
    const { from, until } = coverTimes();
    const covered = await orgOwnerPage.request.post(`/api/on-call/schedules/${created.id}/covers`, { data: { userId: owner.id, startsAt: `${from}:00Z`, endsAt: `${until}:00Z` } });
    expect(covered.ok(), await covered.text()).toBe(true);
    // A person as the step and no link: it pages nobody, and leaves the schedule unused.
    const name = `E2E oc policy ${Date.now()}`;
    removeByName(cleanup, orgOwnerPage.request, 'policies', [name]);
    const policy = await orgOwnerPage.request.post('/api/on-call/policies', { data: { name, steps: [{ targetType: 'user', targetId: owner.id, waitMinutes: 5 }], wholeProject: false } });
    expect(policy.status(), await policy.text()).toBe(201);

    const absent = async (...names: Array<string | RegExp>) => {
      for (const control of names) await expect(page.getByRole('button', { name: control, exact: true })).toHaveCount(0);
    };

    await open(page, '/on-call?tab=schedules');
    await expect(page.getByRole('link', { name: created.name, exact: true })).toBeVisible();
    await expect(page.getByText('Owners and admins can change them.')).toBeVisible();
    await absent('New schedule');

    await open(page, `/on-call/schedules/${created.id}`);
    await expect(page.locator('section[aria-labelledby="oc-cover"]').getByRole('listitem')).toHaveCount(1);
    await expect(page.locator('section[aria-labelledby="oc-day"]').getByRole('listitem').first()).toBeVisible();
    await absent('Edit', 'Delete', 'Add cover', /^Remove cover/);

    await open(page, '/on-call?tab=policies');
    await expect(page.getByRole('list', { name: `Steps of ${name}` })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Choose for this project' })).toBeDisabled();
    await absent('New policy', `Actions for ${name}`, `Send test page for ${name}`);

    const steps = [{ targetType: 'user', targetId: owner.id, waitMinutes: 5 }];
    for (const refused of [
      await page.request.patch(`/api/on-call/schedules/${created.id}`, { data: { name: 'viewer rename' } }),
      await page.request.post(`/api/on-call/schedules/${created.id}/covers`, { data: { userId: owner.id, startsAt: `${from}:00Z`, endsAt: `${until}:00Z` } }),
      await page.request.post('/api/on-call/policies', { data: { name: 'viewer policy', steps, wholeProject: false } }),
    ]) expect(refused.status(), await refused.text()).toBe(403);
  });

  test('the schedule page stays inside a 390px screen @critical', async ({ orgOwnerPage: page, cleanup }) => {
    const owner = await me(page.request);
    const created = await seedSchedule(page.request, cleanup, owner.id);
    const { from, until } = coverTimes();
    const covered = await page.request.post(`/api/on-call/schedules/${created.id}/covers`, { data: { userId: owner.id, startsAt: `${from}:00Z`, endsAt: `${until}:00Z` } });
    expect(covered.ok(), await covered.text()).toBe(true);

    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, `/on-call/schedules/${created.id}`);
    await expect(page.getByRole('grid')).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('section[aria-labelledby="oc-cover"]').getByRole('listitem')).toBeVisible();

    expect(await pastTheRightEdge(page)).toEqual([]);
    const overflow = await page.locator('main').first().evaluate((main) =>
      Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - window.innerWidth));
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
