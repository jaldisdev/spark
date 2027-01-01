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

import type { Page } from '@playwright/test';

import { expect, test } from '../fixtures';

const dialog = (page: Page) => page.locator('#preferences');

test('dismissing a modal goes back to where it was opened, past steps inside it', async ({
  page,
  documents,
}) => {
  await page.goto('/projects');
  const length = await page.evaluate(() => history.length);
  await page.getByRole('link', { name: 'Preferences' }).click();
  await expect(dialog(page)).toBeVisible();
  await page.getByRole('link', { name: 'Advanced' }).click();
  await expect(page.getByRole('heading', { name: 'Advanced preferences' })).toBeVisible();

  await page.getByRole('link', { name: 'Close' }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL('/projects');
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  // Back where the dialog was opened: the entries it added are ahead, not behind.
  expect(await page.evaluate(() => history.length)).toBe(length + 2);
  await page.goForward();
  await expect(dialog(page)).toBeVisible();
  expect(documents()).toBe(1);
});

test('a modal opened directly shows over its background and closes in place', async ({ page }) => {
  await page.goto('/preferences');
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  const length = await page.evaluate(() => history.length);

  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL('/projects');
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  expect(await page.evaluate(() => history.length), 'the entry is replaced').toBe(length);
});

test('without JavaScript, closing links lead to the background', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/preferences/advanced');
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await page.getByRole('link', { name: 'Close' }).click();
  await expect(page).toHaveURL('/projects');
  await expect(page.locator('#preferences')).toHaveCount(0);
  await context.close();
});

test('a modal survives a reload and still closes back to its origin', async ({ page }) => {
  await page.goto('/projects');
  await page.getByRole('link', { name: 'Preferences' }).click();
  await expect(dialog(page)).toBeVisible();
  await page.reload();
  await expect(dialog(page)).toBeVisible();

  await page.getByRole('link', { name: 'Close' }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL('/projects');
  await page.goForward();
  await expect(page).toHaveURL('/preferences');
});

test('the back button closes a modal as usual', async ({ page }) => {
  await page.goto('/projects');
  await page.getByRole('link', { name: 'Preferences' }).click();
  await expect(dialog(page)).toBeVisible();
  await page.goBack();
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL('/projects');
});

test('an open modal names the page, and closing it names the page behind again', async ({
  page,
}) => {
  await page.goto('/projects');
  await expect(page).toHaveTitle('Projects · Spark demo');
  await page.getByRole('link', { name: 'Preferences' }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(page).toHaveTitle('Preferences · Spark demo');
  await page.getByRole('link', { name: 'Close' }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveTitle('Projects · Spark demo');
});

test('a nested slot sharing an outer slot’s name closes back to where it was opened', async ({
  page,
}) => {
  await page.goto('/');
  // The workspace's dialog slot opens its empty projects page from here, and
  // is kept while the project's own dialog slot opens.
  await page.getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await page.getByRole('link', { name: 'Spark' }).click();
  await expect(page.getByRole('heading', { name: 'Project spark' })).toBeVisible();
  const members = page.locator('#members');

  for (const close of [
    page.getByRole('link', { name: 'Close' }),
    page.getByRole('button', { name: 'Dismiss' }),
  ]) {
    await page.getByRole('link', { name: 'Members' }).click();
    await expect(members).toBeVisible();
    await close.click();
    await expect(members).toBeHidden();
    await expect(page).toHaveURL('/projects/spark');
  }
});

test('a nested slot opened directly closes to its layout', async ({ page }) => {
  await page.goto('/projects/spark/members');
  await expect(page.locator('#members')).toBeVisible();
  await page.getByRole('link', { name: 'Close' }).click();
  await expect(page.locator('#members')).toBeHidden();
  await expect(page).toHaveURL('/projects/spark');
});

const photo = (page: Page) => page.locator('#photo');

test('an intercepting route opens a URL over the page it was linked from', async ({
  page,
  documents,
}) => {
  await page.goto('/gallery');
  await page.getByRole('link', { name: 'Photo 1' }).click();
  await expect(photo(page)).toContainText('Photo 1 in the gallery');
  await expect(page).toHaveURL('/photos/1');
  await expect(page.getByRole('heading', { name: 'Gallery', exact: true })).toBeVisible();

  // Inside the modal, the next photo is intercepted too.
  await page.getByRole('link', { name: 'Next photo' }).click();
  await expect(photo(page)).toContainText('Photo 2 in the gallery');
  await expect(page).toHaveURL('/photos/2');
  await expect(page.getByRole('heading', { name: 'Gallery', exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'Close' }).click();
  await expect(photo(page)).toBeHidden();
  await expect(page).toHaveURL('/gallery');
  await page.goForward();
  await expect(photo(page)).toContainText('Photo 1 in the gallery');
  expect(documents()).toBe(1);

  // A reload shows the URL's own page.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Photo 1', exact: true })).toBeVisible();
  await expect(photo(page)).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Gallery', exact: true })).toBeHidden();
});

test('a link out of an intercepting route closes it', async ({ page }) => {
  await page.goto('/gallery');
  await page.getByRole('link', { name: 'Photo 1' }).click();
  await expect(photo(page)).toBeVisible();
  await page.getByRole('link', { name: 'All photos' }).click();
  await expect(page).toHaveURL('/gallery');
  await expect(photo(page)).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Gallery', exact: true })).toBeVisible();
});

test('an intercepting route answers only navigations from its layout', async ({
  page,
  documents,
}) => {
  await page.goto('/photos/1');
  await page.getByRole('link', { name: 'Photo 2' }).click();
  await expect(page).toHaveURL('/photos/2');
  await expect(page.getByRole('heading', { name: 'Photo 2', exact: true })).toBeVisible();
  await expect(photo(page)).toBeHidden();
  expect(documents()).toBe(1);
});
