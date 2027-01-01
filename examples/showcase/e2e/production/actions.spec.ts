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

test('server actions update the page in place and set cookies', async ({
  page,
  context,
  documents,
}) => {
  await page.goto('/guestbook');
  await page.getByRole('button', { name: 'Like (0)' }).click();
  await page.getByRole('button', { name: 'Like (1)' }).click();
  await expect(page.getByRole('button', { name: 'Like (2)' })).toBeVisible();
  await page.getByPlaceholder('Your name').fill('Ada');
  await page.getByRole('button', { name: 'Remember me' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back, Ada' })).toBeVisible();
  expect(documents()).toBe(1);

  const cookies = await context.cookies();
  expect(cookies.find((cookie) => cookie.name === 'name')).toMatchObject({
    value: 'Ada',
    httpOnly: true,
  });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Like (2)' })).toBeVisible();
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('a form action still works as a plain POST', async ({ page }) => {
    await page.goto('/guestbook');
    await page.getByPlaceholder('Your name').fill('Grace');
    await page.getByRole('button', { name: 'Remember me' }).click();
    await expect(page.getByRole('heading', { name: 'Welcome back, Grace' })).toBeVisible();
  });
});
