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

// These pages fail on purpose, so the fixture that fails tests on browser
// errors is not used here.
import { expect, test, type Page } from '@playwright/test';

/** Text inside the overlay's shadow root, or null when it shows nothing there. */
function overlayText(page: Page, selector: string): Promise<string | null> {
  return page.evaluate(
    (selector) =>
      document.querySelector('spark-dev-overlay')?.shadowRoot?.querySelector(selector)
        ?.textContent ?? null,
    selector,
  );
}

test('a server error opens the overlay with its source', async ({ page }) => {
  await page.goto('/broken');
  await expect.poll(() => overlayText(page, '.badge')).toBe('Server error');
  expect(await overlayText(page, '.exception-value')).toBe('This page is broken on purpose.');
  expect(await overlayText(page, '.frame--error .frame-file')).toBe(
    'src/app/default/broken/page.tsx',
  );
  expect((await overlayText(page, '.context-line.current .context-code'))?.trim()).toBe(
    "throw new Error('This page is broken on purpose.');",
  );

  await page.keyboard.press('Escape');
  await expect.poll(() => overlayText(page, '.trigger')).toBe('1 issue');
});

test('the overlay copies the error with its stack and the Spark version', async ({
  context,
  page,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/broken');
  await expect.poll(() => overlayText(page, '.badge')).toBe('Server error');

  await page.getByRole('button', { name: 'Copy error' }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain('## Error Type\nServer error');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('Error: This page is broken on purpose.');
  expect(copied).toContain('src/app/default/broken/page.tsx:');
  expect(copied).toMatch(/Spark version: \d+\.\d+\.\d+/);
});

test('a healthy page shows no overlay', async ({ page }) => {
  await page.goto('/about');
  await expect(page.getByRole('heading', { name: 'About this demo' })).toBeVisible();
  expect(await overlayText(page, '.trigger')).toBeNull();
});

test('browser errors are mapped back to their source', async ({ page }) => {
  await page.goto('/dev-errors');
  // The page renders a hydration mismatch on purpose: it only counts.
  await expect.poll(() => overlayText(page, '.trigger')).toBe('1 issue');

  await page.getByRole('button', { name: 'Throw in a handler' }).click();
  await expect.poll(() => overlayText(page, '.badge')).toBe('Runtime error');
  await expect
    .poll(() => overlayText(page, '.frame--error .frame-file'))
    .toBe('src/components/error-buttons.tsx');
  expect((await overlayText(page, '.context-line.current .context-code'))?.trim()).toBe(
    "throw new Error('A click handler threw.');",
  );
});
