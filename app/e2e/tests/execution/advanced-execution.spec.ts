import { expect } from '@playwright/test';
import { test } from '../../fixtures';
import { accessHeaders } from '../../fixtures/access';
import { NO_WORKER, NO_WORKER_REASON } from '../../fixtures/checkpoint.fixture';
import { createTest, deleteTest } from '../../utils/test-data';

type ExecutionStart = {
  runId: string;
  status: 'queued' | 'running';
  position?: number;
  testType: string;
  location?: string;
};

function sameOriginHeaders(projectId: string): Record<string, string> {
  const baseURL = test.info().project.use.baseURL;
  if (typeof baseURL !== 'string') {
    throw new Error('Playwright baseURL is required for same-origin API requests');
  }

  const origin = new URL(baseURL).origin;
  return {
    Origin: origin,
    Referer: `${origin}/tests`,
    'x-project-id': projectId,
  };
}

async function getActiveProjectId(
  request: import('@playwright/test').APIRequestContext,
): Promise<string> {
  const response = await request.get('/api/projects');
  expect(response.status()).toBe(200);
  const projects = (await response.json()) as {
    currentProject?: { id?: string } | null;
    data?: Array<{ id: string }>;
  };
  const projectId = projects.currentProject?.id ?? projects.data?.[0]?.id;
  expect(projectId).toEqual(expect.any(String));
  return projectId as string;
}

async function deleteRun(
  request: import('@playwright/test').APIRequestContext,
  runId: string,
): Promise<void> {
  // A cancelled run is only deletable once it is terminal; DELETE answers 409
  // while the worker is still stopping it.
  await expect(async () => {
    const response = await request.delete(`/api/runs/${runId}`);
    expect([200, 404]).toContain(response.status());
  }).toPass({ timeout: 30_000 });
}

test.describe('Advanced execution contracts @execution', () => {
  test('saved Playwright execution can be cancelled and inspected through API and UI @critical @positive', async ({
    projectAdminPage,
    cleanup,
  }) => {
    const request = projectAdminPage.request;
    const page = projectAdminPage;
    const projectId = await getActiveProjectId(request);
    const projectHeaders = { 'x-project-id': projectId };
    const created = await createTest(request, {
      title: `E2E cancellable Playwright ${Date.now()}`,
      type: 'browser',
      script: Buffer.from(
        "import { test, expect } from '@playwright/test'; test('wait', async ({ page }) => { await page.waitForTimeout(30000); expect(true).toBe(true); });",
      ).toString('base64'),
    });
    cleanup.add(`test ${created.id}`, () => deleteTest(request, created.id));

    const executeResponse = await request.post(`/api/tests/${created.id}/execute`, {
      headers: sameOriginHeaders(projectId),
      data: {},
    });
    expect(executeResponse.status()).toBe(200);
    const execution = (await executeResponse.json()) as ExecutionStart;
    expect(execution).toMatchObject({
      runId: expect.any(String),
      status: expect.stringMatching(/^(queued|running)$/),
    });
    cleanup.add(`run ${execution.runId}`, () => deleteRun(request, execution.runId));

    const activeResponse = await request.get('/api/executions/running', {
      headers: projectHeaders,
    });
    expect(activeResponse.status()).toBe(200);
    const active = (await activeResponse.json()) as {
      running: Array<{ runId: string }>;
      queued: Array<{ runId: string; queuePosition?: number }>;
      runningCapacity: number;
      queuedCapacity: number;
    };
    expect(active.runningCapacity).toEqual(expect.any(Number));
    expect(active.queuedCapacity).toEqual(expect.any(Number));
    expect([...active.running, ...active.queued]).toContainEqual(
      expect.objectContaining({ runId: execution.runId }),
    );

    const cancelResponse = await request.post(`/api/runs/${execution.runId}/cancel`, {
      headers: projectHeaders,
    });
    expect(cancelResponse.status()).toBe(200);
    // Cancellation is acknowledged first; the run reaches a terminal state once
    // the worker (or the queue-removal path) actually stops it.
    expect(await cancelResponse.json()).toMatchObject({
      success: true,
      runId: execution.runId,
      message: expect.stringMatching(/Run cancelled successfully|Cancellation requested/),
    });

    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/runs/${execution.runId}`, {
            headers: projectHeaders,
          });
          expect(response.status()).toBe(200);
          return (await response.json()) as Record<string, unknown>;
        },
        { timeout: 30_000 },
      )
      .toMatchObject({
        id: execution.runId,
        status: 'error',
        errorDetails: 'Cancellation requested by user',
        trigger: 'manual',
        projectId: expect.any(String),
      });

    const statusResponse = await request.get(`/api/runs/${execution.runId}/status`, {
      headers: projectHeaders,
    });
    expect(statusResponse.status()).toBe(200);
    expect(await statusResponse.json()).toMatchObject({
      runId: execution.runId,
      status: 'error',
      errorDetails: 'Cancellation requested by user',
    });

    await page.setExtraHTTPHeaders(projectHeaders);
    await page.goto(`/runs/${execution.runId}`, { waitUntil: 'load' });
    await expect(page).toHaveURL(new RegExp(`/runs/${execution.runId}$`));
    // While the page streams in, React keeps a second hidden copy outside main.
    const main = page.getByRole('main');
    await expect(main.getByText('Status', { exact: true })).toBeVisible();
    await expect(main.getByText('Cancelled', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /delete/i })).toBeEnabled();
  });

  test('k6 execution uses an available location and exposes location metadata @high @positive', async ({
    projectAdminPage,
    cleanup,
  }) => {
    test.skip(NO_WORKER, NO_WORKER_REASON);
    const request = projectAdminPage.request;
    const projectsResponse = await request.get('/api/projects');
    expect(projectsResponse.status()).toBe(200);
    const projects = (await projectsResponse.json()) as {
      currentProject?: { id?: string } | null;
      data?: Array<{ id: string }>;
    };
    const projectId = projects.currentProject?.id ?? projects.data?.[0]?.id;
    expect(projectId).toEqual(expect.any(String));

    const locationsResponse = await request.get('/api/locations/available', {
      params: { projectId: projectId as string },
    });
    expect(locationsResponse.status()).toBe(200);
    const locationsBody = (await locationsResponse.json()) as {
      success: boolean;
      data: { locations: Array<{ code: string; name: string; isEnabled: boolean; online: boolean }> };
    };
    expect(locationsBody.success).toBe(true);
    expect(locationsBody.data.locations.length).toBeGreaterThan(0);
    for (const location of locationsBody.data.locations) {
      expect(location).toEqual(
        expect.objectContaining({
          code: expect.any(String),
          name: expect.any(String),
          isEnabled: true,
          online: expect.any(Boolean),
        }),
      );
    }
    const location = locationsBody.data.locations[0].code;

    const script = `import http from 'k6/http';\nexport const options = { vus: 1, iterations: 1 };\nexport default function () { http.get('https://httpbin.org/status/200'); }`;
    const created = await createTest(request, {
      title: `E2E k6 location ${Date.now()}`,
      type: 'performance',
      script: Buffer.from(script).toString('base64'),
    });
    cleanup.add(`k6 test ${created.id}`, () => deleteTest(request, created.id));

    const projectHeaders = { 'x-project-id': projectId as string };
    const executeResponse = await request.post(`/api/tests/${created.id}/execute`, {
      headers: sameOriginHeaders(projectId as string),
      data: { location },
    });
    expect(executeResponse.status()).toBe(200);
    const execution = (await executeResponse.json()) as ExecutionStart;
    expect(execution).toMatchObject({
      runId: expect.any(String),
      status: expect.stringMatching(/^(queued|running)$/),
      testType: 'performance',
      location,
    });
    cleanup.add(`k6 run ${execution.runId}`, () => deleteRun(request, execution.runId));

    const cancelResponse = await request.post(`/api/runs/${execution.runId}/cancel`, {
      headers: projectHeaders,
    });
    expect(cancelResponse.status()).toBe(200);
    expect(await cancelResponse.json()).toMatchObject({
      success: true,
      runId: execution.runId,
      message: expect.stringMatching(/Run cancelled successfully|Cancellation requested/),
    });

    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/runs/${execution.runId}`, {
            headers: projectHeaders,
          });
          expect(response.status()).toBe(200);
          return (await response.json()) as Record<string, unknown>;
        },
        { timeout: 30_000 },
      )
      .toMatchObject({
        id: execution.runId,
        status: 'error',
      });
  });

  test('execution and location endpoints enforce authentication and project isolation @high @security', async ({
    request,
    playwright,
  }) => {
    const crossProject = await request.get('/api/locations/available', {
      params: { projectId: '00000000-0000-4000-8000-000000000001' },
    });
    expect(crossProject.status()).toBe(403);
    expect(await crossProject.json()).toEqual({ success: false, error: 'Access denied' });

    const unauthenticated = await playwright.request.newContext({
      baseURL: test.info().project.use.baseURL,
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: accessHeaders(),
    });
    try {
      for (const endpoint of ['/api/executions/running', '/api/locations/available']) {
        const response = await unauthenticated.get(endpoint);
        expect(response.status()).toBe(401);
        expect(await response.json()).toMatchObject({ error: expect.any(String) });
      }
      const cancel = await unauthenticated.post(
        '/api/runs/00000000-0000-4000-8000-000000000001/cancel',
      );
      expect(cancel.status()).toBe(401);
      expect(await cancel.json()).toMatchObject({ error: expect.any(String) });
    } finally {
      await unauthenticated.dispose();
    }
  });
});
