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

import { existsSync, readFileSync } from 'node:fs';

import { expect, test } from '../fixtures';

const text = async (
  request: { get: (url: string) => Promise<{ text: () => Promise<string> }> },
  url: string,
): Promise<string> =>
  /<p id="now">([^<]*)<\/p>/.exec(await (await request.get(url)).text())?.[1] ?? '';

test('what follows connection() is per request, in a hole of the shell', async ({ request }) => {
  expect(existsSync('.build/production/prerendered/pages/now/shell.json')).toBe(true);
  const first = await text(request, '/now');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await text(request, '/now');
  expect(first).toMatch(/^\d{4}-/);
  expect(second).not.toBe(first);
});

test('a page that may wait for the request has an empty shell and still works', async ({
  page,
  context,
}) => {
  await context.addCookies([{ name: 'visitor', value: 'ada', url: 'http://localhost:3200' }]);
  await page.goto('/blocked');
  await expect(page.locator('#who')).toHaveText('ada');
});

test('uncached data is a hole in the shell, however fast it answers', async ({ request }) => {
  const page = '.build/production/prerendered/pages/fresh/shell.json';
  const shell = JSON.parse(readFileSync(page, 'utf8')) as { html: string };
  expect(shell.html).toContain('kept-in-shell');
  expect(shell.html).toContain('Fetching…');
  expect(shell.html).not.toContain('fresh-from-fetch');
  expect(shell.html).toContain('Counting…');
  const manifest = JSON.parse(
    readFileSync('.build/production/prerendered/manifest.json', 'utf8'),
  ) as { path: string; revalidate?: number }[];
  expect(manifest.find((stored) => stored.path === '/fresh')?.revalidate).toBe(60);

  const html = await (await request.get('/fresh')).text();
  expect(html).toContain('fresh-from-fetch');
  expect(html).toMatch(/Visits <!-- -->\d+/);
});

test('a page under ensureStatic = shell keeps a shell, and one requiring navigation is stored whole', async ({
  request,
}) => {
  const pages = '.build/production/prerendered/pages/ensured';
  expect(existsSync(`${pages}/shell.json`)).toBe(true);
  expect(existsSync(`${pages}/whole/index.html`)).toBe(true);
  expect(existsSync(`${pages}/whole/shell.json`)).toBe(false);
  expect(await (await request.get('/ensured')).text()).toMatch(/Welcome, (?:<!-- -->)?stranger/);
  expect(await (await request.get('/ensured/whole')).text()).toContain('Edition of');
});
