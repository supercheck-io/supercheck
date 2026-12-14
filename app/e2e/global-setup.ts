import { request } from '@playwright/test';
import { writeFile } from 'fs/promises';

// Signed-out storage state for every context. Behind Cloudflare Access it holds only the Access
// session cookie (scoped to the target host), so signed-out pages and sign-in reach the app.
export const ACCESS_STATE = 'access-auth-state.json';

export default async function globalSetup(): Promise<void> {
  const clientId = process.env.E2E_CF_ACCESS_CLIENT_ID;
  const clientSecret = process.env.E2E_CF_ACCESS_CLIENT_SECRET;
  const baseURL = process.env.E2E_BASE_URL;
  if (!clientId || !clientSecret || !baseURL) {
    await writeFile(ACCESS_STATE, JSON.stringify({ cookies: [], origins: [] }));
    return;
  }

  // Headers go to the target host only, never to third-party origins a page loads.
  const api = await request.newContext({
    baseURL,
    extraHTTPHeaders: { 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': clientSecret },
    maxRedirects: 0,
  });
  try {
    // A failed request's call log lists the request headers, and reports are uploaded; keep the secret out.
    const response = await api.get('/sign-in').catch(() => {
      throw new Error('Cloudflare Access handshake request failed (network or TLS error).');
    });
    const state = await api.storageState();
    if (!response.ok() || !state.cookies.some((cookie) => cookie.name === 'CF_Authorization')) {
      throw new Error(
        `Cloudflare Access did not accept the E2E service token (HTTP ${response.status()}); ` +
          'check E2E_CF_ACCESS_CLIENT_ID, E2E_CF_ACCESS_CLIENT_SECRET and the Service Auth policy.',
      );
    }
    await api.storageState({ path: ACCESS_STATE });
  } finally {
    await api.dispose();
  }
}
