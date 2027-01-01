//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026-present Jaldis B.V.
//
// Licensed under the MIT OR Apache-2.0 license (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://opensource.org/licenses/MIT
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//

import { expect, test } from '../fixtures';

test('a page with holes is prefetched as its shell, shown at once when followed', async ({
  page,
  context,
  documents,
}) => {
  await context.addCookies([{ name: 'visitor', value: 'ada', url: 'http://localhost:3200' }]);
  const prefetched = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/shell' &&
      response.request().headers()['spark-prefetch'] === '1',
  );
  await page.goto('/go');
  const response = await prefetched;
  expect(response.headers()['spark-shell']).toBe('1');
  // The shell holds nothing of the visitor.
  expect(await response.text()).not.toContain('ada');

  await page.getByRole('link', { name: 'To the shell' }).click();
  await expect(page.locator('#visitor-loading')).toBeVisible();
  await expect(page).toHaveURL(/\/shell$/);
  await expect(page.locator('#visitor')).toHaveText('Welcome, ada');
  await expect(page.locator('#visitor-loading')).toHaveCount(0);
  expect(documents()).toBe(1);
});

test('a page with holes can be prefetched whole, shown complete when followed', async ({
  page,
  context,
  documents,
}) => {
  await context.addCookies([{ name: 'visitor', value: 'ada', url: 'http://localhost:3200' }]);
  const prefetched = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/shell' &&
      response.request().headers()['spark-prefetch'] === 'full',
  );
  await page.goto('/go-full');
  const response = await prefetched;
  expect(response.headers()['spark-shell']).toBeUndefined();
  expect(await response.text()).toContain('ada');

  await page.getByRole('link', { name: 'To the whole shell page' }).click();
  // Sooner than the page's hole could be rendered: it came with the prefetch.
  await expect(page.locator('#visitor')).toHaveText('Welcome, ada', { timeout: 300 });
  expect(documents()).toBe(1);
});
