import type { APIRequestContext } from '@playwright/test';

import { expect, test } from '../../fixtures';
import { ENV_GATED } from '../../reporters/priority-skip-reporter';
import { env } from '../../utils/env';

// RFC 8628 device authorization for `supercheck login`. No browser UI: the CLI polls, the
// session holder approves in the browser (covered by the approval flow tests, not here).
const CLIENT_ID = 'supercheck-cli';
const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const PROJECT_ID = '0197a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

// Browser login is opt-in (DEVICE_AUTH_ENABLED=true); the self-hosted Compose stack leaves it off.
const DEVICE_AUTH_DISABLED =
  'device authorization is disabled on this server (DEVICE_AUTH_ENABLED is not true)';

// An unknown client answers 401 when the feature is on and 503 when it is off, so the probe
// proves availability without minting a grant.
async function requireDeviceAuth(request: APIRequestContext): Promise<void> {
  const probe = await request.post('/api/auth/device/code', {
    form: { client_id: `${CLIENT_ID}-e2e-probe` },
  });
  test.skip(probe.status() === 503, DEVICE_AUTH_DISABLED);
  expect(probe.status(), await probe.text()).toBe(401);
  expect(await probe.json()).toEqual({ error: 'invalid_client' });
}

type DeviceGrant = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};

async function issueGrant(request: APIRequestContext): Promise<DeviceGrant> {
  const response = await request.post('/api/auth/device/code', {
    form: { client_id: CLIENT_ID, hostname: 'e2e-runner' },
  });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as DeviceGrant;
}

test.describe(
  'CLI device login API contracts @api @auth @critical',
  { annotation: { type: ENV_GATED, description: DEVICE_AUTH_DISABLED } },
  () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test('device code returns a short-lived grant and no credential', async ({ request }) => {
      await requireDeviceAuth(request);
      const response = await request.post('/api/auth/device/code', {
        form: { client_id: CLIENT_ID, hostname: 'e2e-runner' },
      });

      expect(response.status(), await response.text()).toBe(200);
      expect(response.headers()['cache-control']).toBe('no-store');
      const grant = (await response.json()) as DeviceGrant;
      expect(grant).toEqual({
        device_code: expect.any(String),
        user_code: expect.any(String),
        verification_uri: expect.stringMatching(/\/device$/),
        verification_uri_complete: expect.stringContaining(
          `/device?code=${encodeURIComponent(grant.user_code)}`,
        ),
        expires_in: 900,
        interval: 5,
      });
      expect(grant.device_code.length).toBeGreaterThan(20);
      // The code is public: only approval in a browser may mint the CLI key.
      expect(JSON.stringify(grant)).not.toMatch(/access_token|sck_live_/);
    });

    test('polling before approval returns authorization_pending', async ({ request }) => {
      await requireDeviceAuth(request);
      const grant = await issueGrant(request);

      const response = await request.post('/api/auth/device/token', {
        form: {
          device_code: grant.device_code,
          client_id: CLIENT_ID,
          grant_type: GRANT_TYPE,
        },
      });

      expect(response.status(), await response.text()).toBe(400);
      expect(response.headers()['cache-control']).toBe('no-store');
      expect(await response.json()).toEqual({
        error: 'authorization_pending',
        interval: 5,
      });
    });

    test('approval without a browser session is rejected', async ({ request }) => {
      await requireDeviceAuth(request);
      const response = await request.post('/api/auth/device/approve', {
        headers: { Origin: new URL(env.baseUrl).origin },
        form: { user_code: 'BCDF-GHJK', project_id: PROJECT_ID },
      });

      expect(response.status(), await response.text()).toBe(401);
      expect(await response.json()).toEqual({ error: 'authentication_required' });
    });

    test('a cross-origin approval is rejected before the session is checked', async ({ request }) => {
      await requireDeviceAuth(request);
      const response = await request.post('/api/auth/device/approve', {
        headers: { Origin: 'https://attacker.invalid' },
        form: { user_code: 'BCDF-GHJK', project_id: PROJECT_ID },
      });

      expect(response.status(), await response.text()).toBe(403);
      expect(await response.json()).toEqual({
        error: 'Cross-origin request is not allowed',
      });
    });
  },
);
