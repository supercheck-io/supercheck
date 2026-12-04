import { expect, test } from '../../fixtures';

// Both AI Fix endpoints validate the body, then authenticate, then enforce same-origin. The
// contract tests follow that order so each rejection proves the check it names.
const ENDPOINTS = ['/api/ai/fix-test', '/api/ai/fix-test-stream'] as const;

const VALID_BODY = {
  failedScript: 'test("checkout", async () => { expect(1).toBe(2); });',
  testType: 'browser',
  testId: '00000000-0000-4000-8000-000000000000',
};

test.describe('AI Fix API unauthenticated contracts @api @critical', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const endpoint of ENDPOINTS) {
    test(`${endpoint} rejects a well-formed unauthenticated request with 401`, async ({ request }) => {
      const response = await request.post(endpoint, { data: VALID_BODY });

      expect(response.status(), await response.text()).toBe(401);
      expect(await response.json()).toMatchObject({
        success: false,
        reason: 'authentication_required',
      });
    });
  }
});

test.describe('AI Fix API authenticated contracts @api @critical', () => {
  for (const endpoint of ENDPOINTS) {
    test(`${endpoint} rejects an explicit cross-origin request with 403`, async ({ request }) => {
      const response = await request.post(endpoint, {
        headers: { Origin: 'https://attacker.invalid' },
        data: VALID_BODY,
      });

      expect(response.status(), await response.text()).toBe(403);
      expect(await response.json()).toEqual({
        error: 'Cross-origin request is not allowed',
      });
    });

    test(`${endpoint} rejects an invalid body with 400`, async ({ request }) => {
      const response = await request.post(endpoint, { data: {} });

      expect(response.status(), await response.text()).toBe(400);
      expect(await response.json()).toEqual({
        success: false,
        reason: 'invalid_request',
        message: 'Invalid request body',
      });
    });
  }
});
