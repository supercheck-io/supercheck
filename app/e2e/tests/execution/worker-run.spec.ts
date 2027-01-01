import { expect, type APIRequestContext } from '@playwright/test';
import { test, type CleanupRegistry } from '../../fixtures';
import { NO_WORKER, NO_WORKER_REASON } from '../../fixtures/checkpoint.fixture';
import { createJob, createProjectSecret, createTest, deleteJob, deleteProjectSecret, deleteTest } from '../../utils/test-data';
import { waitForHydration } from '../../utils/hydration';

// Needs no network: the page is built in the browser, so a run proves the worker, the Kubernetes Job and the
// browser inside it work, and a failure is the test's own assertion, not an unreachable site.
const passing = `import { test, expect } from '@playwright/test';
test('renders a heading', async ({ page }) => {
  await page.setContent('<h1>Worker E2E</h1>');
  await expect(page.locator('h1')).toHaveText('Worker E2E');
});`;
const failing = `import { test, expect } from '@playwright/test';
test('expects a heading that is not there', async ({ page }) => {
  await page.setContent('<h1>Worker E2E</h1>');
  await expect(page.locator('h1')).toHaveText('Another heading', { timeout: 2000 });
});`;

async function projectHeaders(request: APIRequestContext) {
  const projectId = ((await (await request.get('/api/projects')).json()) as { currentProject: { id: string } }).currentProject.id;
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  return { Origin: origin, Referer: `${origin}/tests`, 'x-project-id': projectId };
}

type RunState = { status: string; errorDetails?: string | null; logsUrl?: string | null };

// The first run waits for the worker to schedule the Job and start its browser.
async function waitForRun(request: APIRequestContext, cleanup: CleanupRegistry, runId: string, headers: Record<string, string>) {
  cleanup.add(`run ${runId}`, () =>
    expect(async () => {
      // 404: already gone. Anything else (a 500 from artifact cleanup, a 409 while still stopping) is retried, then fails.
      expect([200, 404]).toContain((await request.delete(`/api/runs/${runId}`)).status());
    }).toPass({ timeout: 30_000 }),
  );
  let run: RunState = { status: 'queued' };
  await expect
    .poll(
      async () => {
        run = (await (await request.get(`/api/runs/${runId}`, { headers })).json()) as RunState;
        return run.status;
      },
      { timeout: 240_000, message: `run ${runId} never finished` },
    )
    .toMatch(/^(passed|failed|error)$/);
  return run;
}

async function runToTerminal(request: APIRequestContext, cleanup: CleanupRegistry, script: string, label: string, type = 'browser') {
  const headers = await projectHeaders(request);
  const created = await createTest(request, {
    title: `E2E worker ${label} ${Date.now()}`,
    type,
    script: Buffer.from(script).toString('base64'),
  });
  cleanup.add(`test ${created.id}`, () => deleteTest(request, created.id));
  const start = await request.post(`/api/tests/${created.id}/execute`, { headers, data: {} });
  expect(start.status(), await start.text()).toBe(200);
  const { runId } = (await start.json()) as { runId: string };
  return { runId, run: await waitForRun(request, cleanup, runId, headers) };
}

test.describe('Worker execution @execution', () => {
  test.skip(NO_WORKER, NO_WORKER_REASON);
  // The poll below waits up to 240 s for the first Job to start its browser.
  test.setTimeout(300_000);

  test('a Playwright test runs through the worker and the run shows passed @critical @positive', async ({ projectAdminPage: page, cleanup }) => {
    const { runId, run } = await runToTerminal(page.request, cleanup, passing, 'pass');
    expect(run.status, run.errorDetails ?? '').toBe('passed');

    await page.goto(`/runs/${runId}`);
    await waitForHydration(page);
    await expect(page.getByText('Passed', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  });

  test('a test with a known failure shows a failed run @critical @negative', async ({ projectAdminPage: page, cleanup }) => {
    const { runId, run } = await runToTerminal(page.request, cleanup, failing, 'fail');
    // The worker also records its own errors (a Job or browser that never started) as "failed", but with their own
    // message. Playwright's "1 failed" summary means the test ran and its assertion did not hold.
    expect(run.status, run.errorDetails ?? '').toBe('failed');
    expect(run.errorDetails).toMatch(/^1 failed\b/);

    await page.goto(`/runs/${runId}`);
    await waitForHydration(page);
    await expect(page.getByText('Failed', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  });

  test('a project secret printed by a test is masked in the run output @critical @security', async ({ projectAdminPage: page, cleanup }) => {
    const request = page.request;
    const key = `E2E_${Date.now()}`;
    const value = `s3cr3t-${Date.now()}-value`;
    const secret = await createProjectSecret(request, key, value);
    cleanup.add(`secret ${secret.id}`, () => deleteProjectSecret(request, secret.projectId, secret.id));
    // k6, because its output is kept as a plain log the API can return.
    const script = `import 'k6';
export const options = { vus: 1, iterations: 1 };
export default function () {
  const value = getSecret('${key}');
  console.log('length ' + value.length + ' value ' + value);
}`;
    const { run } = await runToTerminal(request, cleanup, script, 'secret', 'performance');
    expect(run.status, run.errorDetails ?? '').toBe('passed');
    expect(run.logsUrl).toBeTruthy();
    const logs = await request.get(run.logsUrl as string);
    expect(logs.status()).toBe(200);
    const text = await logs.text();
    expect(text).toContain(`length ${value.length} value [SECRET]`);
    expect(text).not.toContain(value);
  });

  test('a CI trigger key starts its job without a session, and nothing else does @critical @security', async ({ projectAdminPage: page, playwright, baseURL, cleanup }) => {
    const request = page.request;
    const headers = await projectHeaders(request);
    const seed = await createTest(request, { title: `E2E CI test ${Date.now()}`, type: 'browser', script: Buffer.from(passing).toString('base64') });
    cleanup.add(`test ${seed.id}`, () => deleteTest(request, seed.id));
    const job = await createJob(request, { name: `E2E CI job ${Date.now()}`, testId: seed.id });
    cleanup.add(`job ${job.id}`, () => deleteJob(request, job.id));
    const created = await request.post(`/api/jobs/${job.id}/api-keys`, { headers, data: { name: 'E2E CI' } });
    expect(created.ok(), `key creation answered ${created.status()}`).toBe(true);
    const { apiKey } = (await created.json()) as { apiKey: { key: string } };

    const ci = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    cleanup.add('CI request context', () => ci.dispose());
    expect((await ci.post(`/api/jobs/${job.id}/trigger`)).status()).toBe(401);
    expect((await ci.post(`/api/jobs/${job.id}/trigger`, { headers: { Authorization: `Bearer ${apiKey.key}x` } })).status()).toBe(401);

    const started = await ci.post(`/api/jobs/${job.id}/trigger`, { headers: { Authorization: `Bearer ${apiKey.key}` } });
    expect(started.status()).toBe(200);
    const { data } = (await started.json()) as { data: { runId: string } };
    const run = await waitForRun(request, cleanup, data.runId, headers);
    expect(run.status, run.errorDetails ?? '').toBe('passed');
  });

  test('a script written in the Playground runs, saves and opens again unchanged @critical @positive', async ({ projectAdminPage: page, cleanup }) => {
    const request = page.request;
    const headers = await projectHeaders(request);
    const title = `E2E playground run ${Date.now()}`;
    // One line: the editor indents typed lines itself.
    const script = `import { test, expect } from '@playwright/test'; test('${title}', async ({ page }) => { await page.setContent('<h1>Hi</h1>'); await expect(page.locator('h1')).toHaveText('Hi'); });`;

    await page.goto('/playground');
    await waitForHydration(page);
    const editor = page.locator('.monaco-editor').first();
    await expect(editor).toBeVisible({ timeout: 60_000 });
    await editor.locator('.view-lines').click();
    // Monaco goes by the user agent, which is Windows in this project on every machine.
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await page.keyboard.insertText(script);

    const startedRun = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/test');
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    const { runId } = (await (await startedRun).json()) as { runId: string };
    const run = await waitForRun(request, cleanup, runId, headers);
    expect(run.status, run.errorDetails ?? '').toBe('passed');

    await page.getByPlaceholder('Enter test title').fill(title);
    await page.getByPlaceholder('Enter test description').fill('Written by the Playground test');
    const saved = page.getByRole('button', { name: 'Save', exact: true });
    await expect(saved).toBeEnabled({ timeout: 30_000 });
    await saved.click();
    let id: string | undefined;
    await expect
      .poll(async () => {
        const body = (await (await request.get('/api/tests', { headers, params: { search: title } })).json()) as { data: Array<{ id: string; title: string }> };
        id = body.data.find((row) => row.title === title)?.id;
        return id;
      })
      .toEqual(expect.any(String));
    cleanup.add(`test ${id}`, () => deleteTest(request, id as string));
    await expect(page.getByRole('region', { name: 'Test saved' })).toContainText(title);
    await expect(page.getByRole('link', { name: 'Run it on a schedule' })).toHaveAttribute('href', `/jobs/create/playwright?test=${id}`);

    await page.goto(`/playground/${id}`);
    await expect(page.getByPlaceholder('Enter test title')).toHaveValue(title);
    await expect(page.locator('.monaco-editor .view-lines').first()).toContainText('setContent', { timeout: 60_000 });
    const stored = (await (await request.get(`/api/tests/${id}`, { headers, params: { includeScript: 'true' } })).json()) as { script: string };
    const plain = stored.script.startsWith('import') ? stored.script : Buffer.from(stored.script, 'base64').toString('utf8');
    expect(plain.trim()).toBe(script);
  });
});
