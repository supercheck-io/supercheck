/**
 * Docs and landing screenshot capture, project `docs-shots`.
 *
 * Runs only from .github/workflows/docs-shots.yml, against staging, as the demo organization's
 * owner (auth.setup.ts signs in with the credentials the workflow maps to E2E_TEST_USER_*).
 * Each shot is named exactly like the image it replaces under docs/public/screenshots, so
 * copying the output folder over that folder shows up as in-place replacements in a PR.
 * Dark theme, real dates. Every output is a `.webp`, saved as a PNG master and converted by the
 * workflow: landing images (`site/` and the hero) to 1600x969, docs images to 1600px wide.
 *
 * Not covered by design: vendor frames route navigation cannot produce (alert email/Slack/Teams/
 * Discord renders and invitation emails), billed AI dialogs (AI Create and AI Fix), super-admin
 * pages (a different identity), and run-dependent frames that need a live in-flight run
 * (parallel-execution, streaming/result logs, k6 report comparison). Those stay manual.
 */
import { test, expect, type Page } from '@playwright/test';
import { assertStagingTarget, capture, DOCS_SIZE, LANDING_SIZE, lookupIds, open, SRE_SIZE, stagingHosts, useProject, visit, type Ids, type Output } from './lib';
import { seedShowcase } from './seed';

const isLanding = (file: string) => file.startsWith('site/') || file === 'supercheck-screenshot.webp';

type Ctx = { page: Page; ids: Ids };
type Shot = {
  /** Output files relative to docs/public/screenshots; `site/` and the hero are landing images. */
  files: string[];
  /** Demo project to capture from. Storefront unless a second project helps. */
  project?: 'Storefront' | 'Checkout Platform';
  /** The nine SRE frames keep their existing 1440x900 window (2880x1800). */
  sre?: boolean;
  go: (c: Ctx) => Promise<void>;
};

const at = (route: string | ((ids: Ids) => string | undefined)) => async ({ page, ids }: Ctx) => {
  const target = typeof route === 'string' ? route : route(ids);
  expect(target, `no record to open for ${String(route)}`).toBeTruthy();
  await visit(page, target as string);
};
const then = (route: Parameters<typeof at>[0], ...steps: RegExp[]) => async (c: Ctx) => {
  await at(route)(c);
  for (const step of steps) await open(c.page, step);
};
const id = (build: (value: string) => string, key: keyof Ids) => (ids: Ids) => (ids[key] ? build(ids[key] as string) : undefined);

// Opens a playground test, runs it once and waits for the runner to switch to the Report tab with the report loaded.
const runForReport = (route: Parameters<typeof at>[0]) => async (c: Ctx) => {
  test.setTimeout(300_000); // execution (up to 3 min) plus report load and capture
  await at(route)(c);
  const running = c.page.getByRole('button', { name: /running/i });
  const location = c.page.getByRole('dialog', { name: 'Select Execution Location' });
  const validating = c.page.getByRole('button', { name: /validating/i });
  // k6 Run only toasts "Loading locations…" until locations load, so retry the click,
  // but never while an earlier click is still validating or has already started.
  await expect(async () => {
    if (await running.isVisible()) return;
    if (!(await location.isVisible()) && !(await validating.isVisible())) {
      await c.page.getByRole('button', { name: 'Run', exact: true }).click({ timeout: 5_000 });
    }
    // k6 tests ask for a location first when the project has more than one.
    if (await location.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) {
      await location.getByRole('button', { name: 'Run Test' }).click();
    }
    await expect(running).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 90_000 });
  await expect(running).toHaveCount(0, { timeout: 180_000 });
  await expect(c.page.frameLocator('iframe').first().locator('body')).not.toBeEmpty({ timeout: 60_000 });
};

const ORG = '/org-admin';
const SHOTS: Record<string, Shot> = {
  // Batch 1 (P1): landing and highest drift.
  dashboard: { files: ['dashboard.webp', 'site/dashboard.webp'], go: at('/') },
  'monitors-list': { files: ['monitors-list.webp', 'site/monitors-list.webp'], go: at('/monitors') },
  'monitor-details': { files: ['monitor-details.webp', 'site/monitor-details.webp', 'supercheck-screenshot.webp'], go: at(id((v) => `/monitors/${v}`, 'monitor')) },
  'monitor-report': { files: ['monitor-report.webp'], go: async ({ page, ids }) => {
    // The report button shows only on a failed synthetic check with a saved report.
    test.skip(!ids.reportMonitor, 'no synthetic monitor has a failed check with a saved report');
    await visit(page, `/monitors/${ids.reportMonitor}`);
    const button = page.getByRole('button', { name: 'View test report' }).first();
    const shown = await button.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
    test.skip(!shown, 'the failed check is not on the first page of results');
    await button.click();
    await expect(page.frameLocator('iframe').getByText(/total time/i)).toBeVisible({ timeout: 30_000 });
  } },
  'incident-workspace-overview': { files: ['incident-workspace-overview.webp', 'site/incident-workspace-overview.webp'], sre: true, go: at(id((v) => `/incidents/${v}`, 'incidentResolved')) },
  'incident-evidence-brief': { files: ['incident-evidence-brief.webp'], sre: true, go: at(id((v) => `/incidents/${v}?tab=investigation`, 'incidentResolved')) },
  'incident-postmortem': { files: ['incident-postmortem.webp'], sre: true, go: at(id((v) => `/incidents/${v}?tab=postmortem`, 'incidentResolved')) },
  'sre-incidents-queue': { files: ['sre-incidents-queue.webp'], sre: true, go: at('/incidents') },
  'sre-incident-trends': { files: ['sre-incident-trends.webp'], sre: true, go: at('/incidents/analytics') },
  'sre-copilot-chat': { files: ['sre-copilot-chat.webp', 'site/sre-copilot-chat.webp'], sre: true, go: at('/copilot') },
  'status-page-external': { files: ['status-page-external.webp', 'site/status-page-public.webp'], go: at(id((v) => `/status-pages/${v}/public`, 'statusPage')) },
  'status-page-incident-external': {
    files: ['status-page-incident-external.webp'],
    go: async (c) => {
      await at(id((v) => `/status-pages/${v}/public`, 'statusPage'))(c);
      // The public incident page id is not in any list API, so follow the first incident link.
      const link = c.page.locator('a[href*="/incidents/"]').first();
      await expect(link, 'the public status page lists no incident').toBeVisible();
      await link.click();
      await c.page.waitForURL(/\/incidents\//);
      await c.page.waitForLoadState('domcontentloaded');
    },
  },
  'status-page-create-incident': { files: ['status-page-create-incident.webp', 'site/status-page-create-incident.webp'], go: then(id((v) => `/status-pages/${v}?tab=incidents`, 'statusPage'), /new status update/i) },

  // Batch 2 (P1): forms and new features.
  'create-http-monitor': { files: ['create-http-monitor.webp', 'site/create-http-monitor.webp'], go: at('/monitors/create?type=http_request') },
  'create-website-monitor': { files: ['create-website-monitor.webp'], go: at('/monitors/create?type=website') },
  'create-ping-monitor': { files: ['create-ping-monitor.webp'], go: at('/monitors/create?type=ping_host') },
  'create-port-monitor': { files: ['create-port-monitor.webp'], go: at('/monitors/create?type=port_check') },
  'create-synthetic-monitor': { files: ['create-synthetic-monitor.webp', 'site/create-synthetic-monitor.webp'], go: at('/monitors/create?type=synthetic_test') },
  'create-monitor-alerts-setting': { files: ['create-monitor-alerts-setting.webp'], go: async (c) => {
    await at('/monitors/create?type=http_request&wizardStep=alerts')(c);
    const alerts = c.page.getByRole('switch', { name: /enable alerts/i });
    await expect(alerts).toBeVisible();
    if ((await alerts.getAttribute('aria-checked')) !== 'true') await alerts.click();
  } },
  'notification-channels': { files: ['notification-channels.webp', 'site/notification-channels.webp'], sre: true, go: at('/notifications') },
  'alert-history': { files: ['alert-history.webp'], sre: true, go: at('/notifications?tab=history') },
  // New images, no existing file to replace (names chosen for the docs pages that lack a screenshot).
  'heartbeat-monitor-details': { files: ['heartbeat-monitor-details.webp'], go: at(id((v) => `/monitors/${v}`, 'heartbeatMonitor')) },
  'mcp-monitor-details': { files: ['mcp-monitor-details.webp'], go: at(id((v) => `/monitors/${v}`, 'mcpMonitor')) },
  'create-heartbeat-monitor': { files: ['create-heartbeat-monitor.webp'], go: at('/monitors/create?type=heartbeat') },
  'create-ai-endpoint-monitor': { files: ['create-ai-endpoint-monitor.webp'], go: at('/monitors/create?type=ai_endpoint') },
  'create-mcp-monitor': { files: ['create-mcp-monitor.webp'], go: at('/monitors/create?type=mcp_server') },
  'maintenance-windows': { files: ['maintenance-windows.webp'], go: at('/monitors?tab=maintenance') },
  'notification-channel-dialog': { files: ['notification-channel-dialog.webp'], go: at('/notifications?create=true') },
  'agent-test-editor': { files: ['agent-test-editor.webp'], go: at(id((v) => `/playground/${v}`, 'agentTest')) },
  'project-setup': { files: ['project-setup.webp'], go: at('/setup') },
  'project-setup-welcome': { files: ['project-setup-welcome.webp'], go: at('/setup/welcome') },

  // Batch 3 (P2): chrome drift.
  'jobs-list': { files: ['jobs-list.webp'], go: at('/jobs') },
  'job-runs': { files: ['job-runs.webp'], go: at('/runs') },
  'create-job-form': { files: ['create-job-form.webp'], go: at('/jobs/create/playwright') },
  'tests-list': { files: ['tests-list.webp'], go: at('/tests') },
  'playground-editor': { files: ['playground-editor.webp', 'site/playground-editor.webp'], go: at(id((v) => `/playground/${v}`, 'playwrightTest')) },
  'playground-report': { files: ['playground-report.webp'], go: runForReport(id((v) => `/playground/${v}`, 'playwrightTest')) },
  'performance-test-editor': { files: ['performance-test-editor.webp'], go: at(id((v) => `/playground/${v}`, 'k6Test')) },
  'performance-test-report': { files: ['performance-test-report.webp'], go: runForReport(id((v) => `/playground/${v}`, 'k6Test')) },
  'dashboard-k6-analytics': { files: ['dashboard-k6-analytics.webp'], go: at('/runs?view=k6') },
  'dashboard-k6-compare-dialog': { files: ['dashboard-k6-compare-dialog.webp'], go: then('/runs?view=k6', /compare runs/i) },
  'dashboard-playwright-analytics': { files: ['dashboard-playwright-analytics.webp'], go: at('/runs?view=playwright') },
  'requirements-list': { files: ['requirements-list.webp', 'site/requirements-list.webp'], go: at('/requirements') },
  'quick-create': { files: ['quick-create.webp'], go: at('/create') },
  'sre-services-catalog': { files: ['sre-services-catalog.webp'], go: at('/services') },
  'sre-service-detail': { files: ['sre-service-detail.webp'], sre: true, go: at(id((v) => `/services/${v}`, 'service')) },
  'sre-add-service-dialog': { files: ['sre-add-service-dialog.webp'], go: then('/services', /add service/i) },
  'sre-add-connector-dialog': { files: ['sre-add-connector-dialog.webp', 'site/sre-add-connector-dialog.webp'], go: then(`${ORG}?tab=integrations`, /add connector/i) },
  'sre-integrations-saved-queries': { files: ['sre-integrations-saved-queries.webp'], go: at(`${ORG}?tab=integrations&section=saved-queries`) },
  'status-pages-list': { files: ['status-pages-list.webp'], go: at('/status-pages') },
  'status-page-create': { files: ['status-page-create.webp'], go: at('/status-pages?create=true') },
  'status-page-overview': { files: ['status-page-overview.webp'], go: at(id((v) => `/status-pages/${v}`, 'statusPage')) },
  'status-page-components': { files: ['status-page-components.webp', 'site/status-page-components.webp'], go: at(id((v) => `/status-pages/${v}?tab=components`, 'statusPage')) },
  'status-page-add-component': { files: ['status-page-add-component.webp'], go: then(id((v) => `/status-pages/${v}?tab=components`, 'statusPage'), /add component/i) },
  'status-page-incidents': { files: ['status-page-incidents.webp'], go: at(id((v) => `/status-pages/${v}?tab=incidents`, 'statusPage')) },
  'status-page-subscribers': { files: ['status-page-subscribers.webp'], go: at(id((v) => `/status-pages/${v}?tab=subscribers`, 'statusPage')) },
  'status-page-settings': { files: ['status-page-settings.webp'], go: at(id((v) => `/status-pages/${v}?tab=settings`, 'statusPage')) },
  // /org-admin has no overview tab; its landing view (Projects) is the frame the docs use as the overview.
  'org-admin-overview': { files: ['org-admin-overview.webp'], go: at(ORG) },
  'org-admin-projects': { files: ['org-admin-projects.webp'], go: at(`${ORG}?tab=projects`) },
  'org-admin-create-project': { files: ['org-admin-create-project.webp'], go: then(`${ORG}?tab=projects`, /create project/i) },
  'org-admin-audit-list': { files: ['org-admin-audit-list.webp'], go: at(`${ORG}?tab=audit`) },
  'org-admin-member-invite-dialog': { files: ['org-admin-member-invite-dialog.webp', 'site/org-admin-member-invite-dialog.webp'], go: then(`${ORG}?tab=members`, /invite member/i) },
  'org-admin-private-agents': { files: ['org-admin-private-agents.webp'], go: at(`${ORG}?tab=private-agents`) },
  'connected-apps': { files: ['connected-apps.webp'], go: at('/connected-apps') },
  'variables-list': { files: ['variables-list.webp'], go: at('/variables') },
  'add-variable': { files: ['add-variable.webp'], go: at('/variables?create=true') },

  // Batch 4: pages and dialogs that had no capture. Existing images get refreshed here too;
  // the two-factor frames only open the setup form and never confirm it.
  'add-secret': { files: ['add-secret.webp'], go: async (c) => {
    await at('/variables?create=true&type=secret')(c);
    await expect(c.page.getByRole('dialog')).toBeVisible({ timeout: 15_000 });
  } },
  'create-incident-dialog': { files: ['create-incident-dialog.webp'], go: async (c) => {
    // ?new=1 opens the declare form without touching the create button's permission state.
    await at('/incidents?new=1')(c);
    await expect(c.page.getByRole('dialog', { name: 'Declare incident' })).toBeVisible({ timeout: 15_000 });
  } },
  'create-job-select-tests': { files: ['create-job-select-tests.webp'], go: then('/jobs/create/playwright', /select tests/i) },
  'code-template': { files: ['code-template.webp'], go: then(id((v) => `/playground/${v}`, 'playwrightTest'), /^templates$/i) },
  'create-job-alerts-config': { files: ['create-job-alerts-config.webp'], go: async (c) => {
    await at('/jobs/create/playwright?step=alerts')(c);
    await expect(c.page.getByText('Alert Settings').first()).toBeVisible({ timeout: 15_000 });
  } },
  'notification-channel-pagerduty': { files: ['notification-channel-pagerduty.webp'], go: async (c) => {
    // PagerDuty is a webhook preset: choose it in the channel-type picker and show the typed routing key.
    await at('/notifications?create=true&type=webhook')(c);
    const dialog = c.page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await dialog.getByTestId('channel-type-select').click();
    await c.page.getByRole('option', { name: 'PagerDuty', exact: true }).click();
    await expect(dialog.getByLabel('Routing key')).toBeVisible({ timeout: 10_000 });
  } },
  'status-page-subscribe-email': { files: ['status-page-subscribe-email.webp'], go: async (c) => {
    await at(id((v) => `/status-pages/${v}/public`, 'statusPage'))(c);
    const subscribe = c.page.getByRole('button', { name: /subscribe to updates/i }).first();
    test.skip(!(await subscribe.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false)), 'the public status page has subscriptions turned off');
    await subscribe.click();
    const email = c.page.getByRole('tab', { name: /email/i });
    test.skip(!(await email.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)), 'email subscriptions are off');
    await email.click();
    await expect(c.page.getByText(/subscribe via email/i).first()).toBeVisible({ timeout: 10_000 });
  } },
  'status-page-subscribe-slack': { files: ['status-page-subscribe-slack.webp'], go: async (c) => {
    await at(id((v) => `/status-pages/${v}/public`, 'statusPage'))(c);
    const subscribe = c.page.getByRole('button', { name: /subscribe to updates/i }).first();
    test.skip(!(await subscribe.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false)), 'the public status page has subscriptions turned off');
    await subscribe.click();
    const slack = c.page.getByRole('tab', { name: /slack/i });
    test.skip(!(await slack.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)), 'Slack subscriptions are off');
    await slack.click();
  } },
  // Organization → CLI Tokens and Subscription. The subscription tab exists on Cloud only.
  'org-admin-cli-tokens': { files: ['org-admin-cli-tokens.webp'], go: at(`${ORG}?tab=cli-tokens`) },
  'org-admin-subscription': { files: ['org-admin-subscription.webp'], go: async (c) => {
    await at(`${ORG}?tab=subscription`)(c);
    const tab = c.page.getByRole('tab', { name: 'Subscription' });
    test.skip(!(await tab.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)), 'the subscription tab is Cloud only');
  } },
  // Account → Security. Never submit: the setup form is opened and left unconfirmed.
  'two-factor-settings': { files: ['two-factor-settings.webp'], go: async ({ page }) => {
    await visit(page, '/');
    await page.getByTestId('user-menu').click();
    await page.getByTestId('account-menu-item').click();
    await page.getByRole('tab', { name: 'Security' }).click();
    await expect(page.getByRole('heading', { name: 'Two-factor authentication' })).toBeVisible({ timeout: 15_000 });
  } },
  'two-factor-setup': { files: ['two-factor-setup.webp'], go: async ({ page }) => {
    await visit(page, '/');
    await page.getByTestId('user-menu').click();
    await page.getByTestId('account-menu-item').click();
    await page.getByRole('tab', { name: 'Security' }).click();
    const setup = page.getByRole('button', { name: 'Set up two-factor authentication' });
    test.skip(!(await setup.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false)), 'two-factor authentication is already on');
    await expect(setup).toBeEnabled({ timeout: 15_000 });
    await setup.click();
    await expect(page.getByText(/confirm it's you to start setup/i)).toBeVisible();
  } },
};

const idsByProject = new Map<string, Promise<Ids>>();

test.describe('docs screenshots', () => {
  test.beforeAll(() => {
    assertStagingTarget();
  });

  for (const [name, shot] of Object.entries(SHOTS)) {
    test(name, async ({ page }) => {
      const { baseUrl, host } = assertStagingTarget();
      const project = shot.project ?? 'Storefront';
      await useProject(page, baseUrl, project);
      if (!idsByProject.has(project)) {
        // The first shot of a project seeds what the showcase lacks, then looks up the route ids.
        test.setTimeout(900_000); // two k6 job runs on a first seed
        const seed = project === 'Storefront' ? seedShowcase(page, baseUrl) : Promise.resolve();
        idsByProject.set(project, seed.then(() => lookupIds(page.request)));
      }
      await shot.go({ page, ids: await (idsByProject.get(project) as Promise<Ids>) });
      const outputs: Output[] = shot.files.map((file) => ({ file, size: isLanding(file) ? LANDING_SIZE : shot.sre ? SRE_SIZE : DOCS_SIZE }));
      await capture(page, await stagingHosts(page.request, host), outputs);
    });
  }
});
