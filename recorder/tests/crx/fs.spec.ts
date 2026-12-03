/**
 * Copyright (c) Rui Figueiras.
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

import { test, expect } from './crxTest';

test('should work with memfs @smoke', async ({ runCrxTest }) => {
  const base64 = await runCrxTest(async ({ fs, page, server }) => {
    fs.mkdirSync('/screenshots');
    await page.setViewportSize({ width: 500, height: 500 });
    await page.goto(server.PREFIX + '/grid.html');
    await page.screenshot({ path: '/screenshots/grid.png' });
    const data = await fs.promises.readFile('/screenshots/grid.png');
    return data.toString('base64');
  });

  // A screenshot written through page.screenshot and read back through memfs must
  // be a complete PNG of the requested size. Pixel goldens depend on the runner's
  // fonts and Chromium build, so they cannot be compared across machines.
  const png = Buffer.from(base64, 'base64');
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(png.readUInt32BE(16)).toBe(500);
  expect(png.readUInt32BE(20)).toBe(500);
  expect(png.includes(Buffer.from('IEND'))).toBe(true);
});
