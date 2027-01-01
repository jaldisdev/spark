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

test('global middleware wraps the application', async ({ request }) => {
  expect((await request.get('/')).headers()['x-middleware']).toBe('global');
});

test('global middleware can rewrite to another route', async ({ page }) => {
  await page.goto('/legacy-blog/7');
  await expect(page.getByRole('heading', { name: 'Post by number: 7' })).toBeVisible();
  await expect(page).toHaveURL('/legacy-blog/7');
});

test('route middleware wraps its directory and sees its params', async ({ request }) => {
  expect((await request.get('/projects/apollo')).headers()['x-workspace']).toBe(
    '{"project":"apollo"}',
  );
  expect((await request.get('/about')).headers()['x-workspace']).toBeUndefined();
});
