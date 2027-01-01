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

test('a configured redirect answers before any route', async ({ request }) => {
  const response = await request.get('/home', { maxRedirects: 0 });
  expect(response.status()).toBe(308);
  expect(response.headers()['location']).toBe('/');
});

test('a rewrite renders another route under the same URL', async ({ page, documents }) => {
  await page.goto('/posts/9');
  await expect(page.getByRole('heading', { name: 'Post by number: 9' })).toBeVisible();
  await expect(page.locator('#via')).toHaveText('Reached via posts');

  await page.goto('/');
  await page.getByRole('link', { name: 'Post 9 (rewritten)' }).click();
  await expect(page.locator('#via')).toHaveText('Reached via posts');
  await expect(page).toHaveURL('/posts/9');
  expect(documents()).toBe(2);
});

test('configured headers apply to matching paths', async ({ request }) => {
  expect((await request.get('/blog/7')).headers()['x-section']).toBe('blog');
  expect((await request.get('/about')).headers()['x-section']).toBeUndefined();
});
