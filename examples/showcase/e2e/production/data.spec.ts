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

import { expect, test, upstreamHits } from '../fixtures';

test('the key-value store keeps what actions write', async ({ page }) => {
  await page.goto('/visits');
  const count = page.locator('#count');
  const before = Number((await count.textContent())?.replace(/\D/g, ''));
  await page.getByRole('button', { name: 'Count me' }).click();
  await expect(count).toHaveText(`Counted ${String(before + 1)}`);
});

test('fetch is cached, shared by concurrent requests and revalidated by tag', async ({
  page,
  request,
}) => {
  const clock = async (): Promise<string> => {
    const html = await (await request.get('/cached')).text();
    return /<p id="clock">([^<]*)<\/p>/.exec(html)?.[1] ?? '';
  };
  // Start from a fresh entry, then load concurrently.
  await page.goto('/cached');
  await page.getByRole('button', { name: 'Refresh the clock' }).click();
  await expect(page.locator('#clock')).toHaveText(/tick \d+/);
  const before = await upstreamHits();
  const values = await Promise.all(Array.from({ length: 6 }, clock));
  expect(new Set(values).size).toBe(1);
  expect(await upstreamHits()).toBe(before);

  const shown = await page.locator('#clock').textContent();
  await page.getByRole('button', { name: 'Refresh the clock' }).click();
  await expect(page.locator('#clock')).not.toHaveText(shown ?? '');
  expect(await upstreamHits()).toBe(before + 1);
});

test('static files are compressed and cached for good', async ({ page, request }) => {
  await page.goto('/');
  const script = await page
    .locator('script[type="module"][src^="/.build/"]')
    .first()
    .getAttribute('src');
  expect(script).not.toBeNull();
  const response = await request.get(script ?? '', { headers: { 'accept-encoding': 'br' } });
  expect(response.headers()['content-encoding']).toBe('br');
  expect(response.headers()['cache-control']).toBe('public, max-age=31536000, immutable');
});
