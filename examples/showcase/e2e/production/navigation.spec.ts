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

test('<Link> navigates on the client and keeps parallel slots', async ({ page, documents }) => {
  await page.goto('/projects');
  await expect(page.locator('#console')).toHaveText(/Console closed/);

  await page.getByRole('link', { name: 'Billing console' }).click();
  await expect(page.getByText('Console showing the billing pane.')).toBeVisible();
  await expect(page.locator('#workspace')).toContainText('Projects');

  await page.goBack();
  await expect(page.getByText('Console closed.')).toBeVisible();
  await page.goForward();
  await expect(page.getByText('Console showing the billing pane.')).toBeVisible();

  await page.getByRole('link', { name: 'Post 7' }).click();
  await expect(page.getByRole('heading', { name: 'Post by number: 7' })).toBeVisible();
  expect(documents()).toBe(1);
});

test('a plain <a> is an ordinary page load', async ({ page, documents }) => {
  await page.goto('/blog/7');
  await page.getByRole('link', { name: 'Next post' }).click();
  await expect(page.getByRole('heading', { name: 'Post by number: 8' })).toBeVisible();
  expect(documents()).toBe(2);
});

test('a permanent redirect from a page is followed on the client', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Old about' }).click();
  await expect(page.getByRole('heading', { name: 'About this demo' })).toBeVisible();
  await expect(page).toHaveURL('/about');
});

test('navigation hooks report the route, params and segments', async ({ page }) => {
  await page.goto('/projects/apollo?tab=files&tab=history');
  await expect(page.locator('#where')).toHaveText(
    '/projects/apollo?tab=files&tab=history · params {"project":"apollo"} · segments ["(workspace)","projects","apollo"]',
  );
  await page.getByRole('link', { name: 'Post 7' }).click();
  await expect(page.locator('#where')).toHaveText(
    '/blog/7 · params {"id":7} · segments ["blog","7"]',
  );
});
