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

test('prerendered pages are rendered once, at build time', async ({ request }) => {
  const first = await request.get('/handbook/intro');
  const second = await request.get('/handbook/intro?utm_source=test');
  expect(first.status()).toBe(200);
  const stamp = (html: string) => /id="rendered-at">([^<]+)</.exec(html)?.[1];
  expect(stamp(await first.text())).toBe(stamp(await second.text()));
  expect(first.headers()['last-modified']).toBeDefined();

  // A chapter generateStaticParams did not list renders per request.
  const unlisted = await request.get('/handbook/appendix');
  expect(unlisted.status()).toBe(200);
  expect(unlisted.headers()['last-modified']).toBeUndefined();
});

test('client navigations between prerendered pages use their payload', async ({
  page,
  documents,
}) => {
  await page.goto('/handbook/intro');
  await page.getByRole('link', { name: 'Routing' }).click();
  await expect(page.getByRole('heading', { name: 'Handbook: routing' })).toBeVisible();
  expect(documents()).toBe(1);
});

const renderedAt = async (response: { text(): Promise<string> }) =>
  /id="rendered-at">([^<]+)</.exec(await response.text())?.[1];

test('a prerendered page past its revalidate time is served while it renders again', async ({
  request,
}) => {
  const first = await renderedAt(await request.get('/bulletin'));
  await expect
    .poll(async () => renderedAt(await request.get('/bulletin')), { timeout: 10_000 })
    .not.toBe(first);
});

test('invalidating the tag of its data renders a prerendered page again', async ({
  page,
  request,
}) => {
  await page.goto('/clockboard');
  const before = await page.locator('#rendered-at').textContent();
  await page.getByRole('button', { name: 'Refresh the board' }).click();
  await expect
    .poll(async () => renderedAt(await request.get('/clockboard')), { timeout: 10_000 })
    .not.toBe(before);
});

test('pages of host groups are prerendered for their hosts', async ({ request }) => {
  const docs = await request.get('/', { headers: { host: 'docs.localhost' } });
  expect(await docs.text()).toContain('Spark docs');
  expect(docs.headers()['last-modified']).toBeDefined();
  // The same path on another host is the other page, rendered per request.
  const home = await request.get('/');
  expect(home.headers()['last-modified']).toBeUndefined();
});

test('catch-all middleware can leave prerendered pages alone', async ({ request }) => {
  expect((await request.get('/handbook/intro')).headers()['x-middleware']).toBeUndefined();
  expect((await request.get('/about')).headers()['x-middleware']).toBe('global');
});
