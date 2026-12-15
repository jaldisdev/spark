//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026 Jaldis B.V.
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

import { expect, test } from './fixtures';

const kept = (path: string, file: string): boolean =>
  existsSync(`.build/production/prerendered/pages${path}/${file}`);

test('a page without holes is kept whole and served from its file', async ({ request }) => {
  expect(kept('', 'index.html')).toBe(true);
  const response = await request.get('/');
  expect(response.headers()['spark-cache']).toBe('HIT');
  expect(await response.text()).toContain('Cache Components');
});

test('a page without holes behind middleware is resumed, so the middleware runs', async ({
  request,
}) => {
  expect(kept('/greeted', 'shell.json')).toBe(true);
  expect(kept('/greeted', 'index.html')).toBe(false);
  const response = await request.get('/greeted');
  expect(response.headers()['x-greeting']).toBe('hello');
  expect(response.headers()['spark-cache']).toBe('HIT');
  expect(await response.text()).toContain('<h1>Greeted</h1>');
});

test('listed parameters are prerendered, others render per request', async ({ page, request }) => {
  expect(kept('/posts/hello', 'index.html')).toBe(true);
  const first = await (await request.get('/posts/hello')).text();
  const again = await (await request.get('/posts/hello')).text();
  expect(again).toBe(first);
  expect(first).toContain('The post called hello');

  await page.goto('/posts/other');
  await expect(page.locator('#post')).toContainText('The post called other');
});
