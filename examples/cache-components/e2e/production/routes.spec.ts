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

import { existsSync } from 'node:fs';

import { expect, test } from '../fixtures';

test('a value the build did not list gets the shell its route shares at once', async () => {
  expect(existsSync('.build/production/prerendered/pages/articles/[slug]/shell.json')).toBe(true);
  // New on every run: pages stored while serving outlive the server.
  const slug = `second-${String(Date.now())}`;
  const sent = performance.now();
  const response = await fetch(`http://localhost:3200/articles/${slug}`);
  expect(response.headers.get('spark-cache')).toBe('MISS');
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('the page has no body');
  const first = new TextDecoder().decode((await reader.read()).value);
  expect(performance.now() - sent).toBeLessThan(250);
  expect(first).toContain('<h1>Articles</h1>');
  expect(first).toContain('Finding the article…');
  let rest = '';
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    rest += new TextDecoder().decode(chunk.value);
  }
  expect(rest).toContain(`The article called ${slug}`);
});

test('a page resumed from the shell of its route hydrates, and gets its own page later', async ({
  page,
  request,
}) => {
  const slug = `third-${String(Date.now())}`;
  await page.goto(`/articles/${slug}`);
  await expect(page.locator('#article')).toHaveText(`The article called ${slug}`);
  await expect(page.locator('#slug')).toHaveText(`Slug ${slug}`);
  await expect
    .poll(async () => (await request.get(`/articles/${slug}`)).headers()['spark-cache'], {
      timeout: 5000,
    })
    .toBe('HIT');
});
