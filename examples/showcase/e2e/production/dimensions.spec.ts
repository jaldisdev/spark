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

test('a request dimension set in middleware.rs renders pages and layouts', async ({
  page,
  documents,
}) => {
  await page.goto('/language');
  await expect(page.locator('#layout-greeting')).toHaveText('Hello');
  await expect(page.locator('#chosen-by')).toHaveText('Chosen by default');
  await expect(page.locator('#page-language')).toHaveText('Rendered for en');

  await page.getByRole('link', { name: 'Other language page' }).click();
  await expect(page.getByRole('heading', { name: 'Other language page' })).toBeVisible();

  // Once the language changes, the kept layout and the pages remembered for
  // back and forward show the old one: everything comes from the server again.
  await page.getByRole('button', { name: 'Deutsch' }).click();
  await page.getByRole('link', { name: 'Language home' }).click();
  await expect(page.getByRole('heading', { name: 'Language home' })).toBeVisible();
  await expect(page.locator('#layout-greeting')).toHaveText('Hallo');
  await expect(page.locator('#page-language')).toHaveText('Rendered for de');
  await expect(page.locator('#chosen-by')).toHaveText('Chosen by cookie');

  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Other language page' })).toBeVisible();
  await expect(page.locator('#page-language')).toHaveText('Rendered for de');
  expect(documents()).toBe(1);
});
