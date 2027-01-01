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

test('a server component page streams, hydrates and keeps client state', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hello from Spark' })).toBeVisible();
  // The Suspense boundary resolves after the shell.
  await expect(page.getByText(/Rendered on the server at/)).toBeVisible();
  const counter = page.getByRole('button', { name: /Clicked/ });
  await counter.click();
  await counter.click();
  await expect(counter).toHaveText('Clicked 3 times');
});

test('metadata reaches the head through the title template', async ({ page }) => {
  await page.goto('/blog/7');
  await expect(page).toHaveTitle('Post 7 · Spark demo');
  await page.goto('/about');
  await expect(page).toHaveTitle('About · Spark demo');
});

test('interrupts answer with their status and boundary', async ({ page }) => {
  const missing = await page.goto('/nowhere/at/all');
  expect(missing?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Nothing here' })).toBeVisible();

  // Under a loading boundary the 200 is on its way before notFound() runs:
  // the not-found page still renders, and search engines are told to skip it.
  const late = await page.goto('/blog/missing');
  expect(late?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Nothing here' })).toBeVisible();
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);

  const secret = await page.goto('/secret');
  expect(secret?.status()).toBe(403);
  await expect(page.getByRole('heading', { name: 'You may not see this' })).toBeVisible();

  // A layout's refusal wins over its page's redirect, whichever came first
  const vault = await page.goto('/secret/vault');
  expect(vault?.status()).toBe(403);
  await expect(page.getByRole('heading', { name: 'You may not see this' })).toBeVisible();

  // Even when the page's metadata fails as well
  const ledger = await page.goto('/secret/vault/ledger');
  expect(ledger?.status()).toBe(403);

  // A page's redirect wins over its own failing metadata
  await page.goto('/closed');
  await expect(page).toHaveURL(/\/about$/);

  // A client component's redirect while rendering on the server answers with the redirect
  const moved = await page.goto('/moved');
  expect(moved?.request().redirectedFrom()?.url()).toMatch(/\/moved$/);
  await expect(page).toHaveURL(/\/about$/);

  const gone = await page.goto('/gone');
  expect(gone?.status()).toBe(410);
  await expect(page.getByText('This listing was removed.')).toBeVisible();
});

test('a redirect thrown outside rendering is followed, not left uncaught', async ({ page }) => {
  const uncaught: string[] = [];
  page.on('pageerror', (error) => uncaught.push(error.message));
  await page.goto('/later');
  await expect(page).toHaveURL(/\/about$/);
  expect(uncaught).toEqual([]);
});

test('a page that redirects once an action has run leaves no errors behind', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto('/checkin');
  await expect(page).toHaveURL(/\/about$/);
  await page.waitForLoadState('networkidle');
  expect(errors).toEqual([]);
});

test('the title follows a navigation that keeps a parallel route', async ({ page }) => {
  await page.goto('/cockpit/overview');
  await expect(page).toHaveTitle('Spark demo');
  // /projects leaves the console where it is, with the page it showed
  await page.locator('#console').getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await expect(page).toHaveTitle('Projects · Spark demo');
});

test('a ref passed to Link reaches its anchor', async ({ page }) => {
  await page.goto('/linked');
  await expect(page.getByText('The ref holds: A')).toBeVisible();
});

test('a failing page renders the error boundary with a 500', async ({ page }) => {
  const response = await page.goto('/broken');
  expect(response?.status()).toBe(500);
  await expect(page.getByRole('heading', { name: 'Error 500' })).toBeVisible();
});

test('typed converters reach pages as typed values', async ({ page }) => {
  await page.goto('/archive/2024');
  await expect(page.getByText('Next year is 2025.')).toBeVisible();
  await page.goto('/blog/first-post');
  await expect(page.getByRole('heading', { name: 'Post by slug: first-post' })).toBeVisible();
});

test('search parameters keep repeated keys', async ({ page }) => {
  await page.goto('/search?tag=a&tag=b&q=spark');
  await expect(page.locator('#query')).toHaveText('{"tag":["a","b"],"q":"spark"}');
});

test('a slug parameter reaches its page', async ({ page }) => {
  await page.goto('/legal/privacy-policy');
  await expect(page.getByRole('heading', { name: 'Legal document: privacy-policy' })).toBeVisible();
});

test('a redirect after an action shows the page it leads to in the same group', async ({
  page,
}) => {
  await page.goto('/front-desk');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/front-desk\/welcome$/);
  await expect(page.getByRole('heading', { name: 'Welcome' })).toBeVisible();
});
