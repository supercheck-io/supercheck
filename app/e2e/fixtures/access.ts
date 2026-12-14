/**
 * Cloudflare Access for a target deployment behind it.
 *
 * With E2E_CF_ACCESS_CLIENT_ID and E2E_CF_ACCESS_CLIENT_SECRET set, every request to the target
 * origin carries the service-token headers: browser contexts through a context route that matches
 * the target origin only (third-party origins a page loads never see the secret), and API request
 * contexts through extraHTTPHeaders (they only call the target). Strict service-token auth issues no
 * session cookie, so the headers go on each request. Without the variables nothing changes.
 */
import { test as base, type APIRequestContext, type BrowserContext } from '@playwright/test';

export function accessHeaders(): Record<string, string> {
  const id = process.env.E2E_CF_ACCESS_CLIENT_ID;
  const secret = process.env.E2E_CF_ACCESS_CLIENT_SECRET;
  return id && secret ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } : {};
}

/** Adds the Access headers to the target origin's requests in a browser context. */
export async function routeAccess(context: BrowserContext, baseURL = process.env.E2E_BASE_URL): Promise<void> {
  const headers = accessHeaders();
  if (!baseURL || Object.keys(headers).length === 0) return;
  const origin = new URL(baseURL).origin;
  // fallback, not continue: page routes registered by tests still run first and can fulfill.
  await context.route(
    (url) => url.origin === origin,
    (route) => route.fallback({ headers: { ...route.request().headers(), ...headers } }),
  );
}

export const test = base.extend<{ context: BrowserContext; request: APIRequestContext }>({
  context: async ({ context }, use) => {
    await routeAccess(context);
    await use(context);
  },
  request: async ({ playwright, baseURL, storageState, extraHTTPHeaders }, use) => {
    const request = await playwright.request.newContext({
      baseURL,
      storageState,
      extraHTTPHeaders: { ...extraHTTPHeaders, ...accessHeaders() },
    });
    await use(request);
    await request.dispose();
  },
});

export { expect } from '@playwright/test';
