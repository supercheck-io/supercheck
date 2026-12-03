/**
 * Copyright (c) Rui Figueira.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { defineConfig, devices } from '@playwright/test';
import type { CrxFixtureOptions } from './crx/crxTest';

export default defineConfig<CrxFixtureOptions>({
  testDir: './crx',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // GitHub-hosted runners have 4 vCPUs and the suite is fully parallel, so
  // use the available cores instead of running everything serially.
  workers: process.env.CI ? 4 : 2,
  // Each worker runs its own Chromium with extensions on a 4-core runner; the
  // default 5s expect and 30s test budgets are too tight when four run at once.
  timeout: process.env.CI ? 60_000 : 30_000,
  expect: { timeout: process.env.CI ? 15_000 : 5_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:3000',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'Chrome',
      use: {
        ...devices['Desktop Chrome'],
        enabledInIncognito: true,
      },
    },
    ...(process.env.CI ? [] : [{
      name: 'Chrome DevTools',
      use: {
        ...devices['Desktop Chrome'],
        enabledInIncognito: true,
        openDevTools: true,
      },
      timeout: 300_000,
    }]),
  ],
  webServer: {
    command: 'npm run serve',
    url: 'http://127.0.0.1:3000',
    reuseExistingServer: !process.env.CI,
  }
});
