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

import { test as base, expect, type Page } from '@playwright/test';

type Fixtures = {
  /** Uncaught errors in the browser; a test fails if any remain. */
  pageErrors: string[];
  /** How many documents the page loaded: client navigations load none. */
  documents: () => number;
};

export const test = base.extend<Fixtures>({
  pageErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await use(errors);
      expect(errors, 'uncaught errors in the browser').toEqual([]);
    },
    { auto: true },
  ],
  documents: async ({ page }, use) => {
    let documents = 0;
    page.on('request', (request) => {
      if (request.resourceType() === 'document') documents += 1;
    });
    await use(() => documents);
  },
});

export { expect };

/** How often the upstream clock was asked. */
export async function upstreamHits(): Promise<number> {
  return Number(await (await fetch('http://127.0.0.1:4555/hits')).text());
}

/**
 * Open `/fonts` and check that both fonts load from the application, with a
 * size-adjusted fallback face, and that the browser never asks Google.
 */
export async function expectFontsServed(page: Page): Promise<void> {
  const fontRequests: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'font' || /google/.test(request.url())) {
      fontRequests.push(request.url());
    }
  });
  await page.goto('/fonts');
  await page.evaluate(() => document.fonts.ready);

  for (const id of ['local-font', 'google-font', 'variable-font']) {
    const family = await page
      .locator(`#${id}`)
      .evaluate((element) => getComputedStyle(element).fontFamily);
    expect(family, id).toMatch(/^"?__spark_font_[0-9a-f]+"?, "?__spark_font_[0-9a-f]+_fallback"?/);
    // The fallback face is only a stand-in and stays unloaded once the font is there.
    const primary = family.split(',')[0] ?? family;
    const loaded = await page.evaluate((name) => document.fonts.check(`16px ${name}`), primary);
    expect(loaded, `${id} is loaded`).toBe(true);
  }
  const fallbacks = await page.evaluate(() =>
    [...document.styleSheets]
      .flatMap((sheet) => [...sheet.cssRules])
      .map((rule) => rule.cssText)
      .filter((text) => text.includes('_fallback') && text.includes('size-adjust')),
  );
  expect(fallbacks.length).toBe(2);
  expect(fontRequests.length).toBeGreaterThan(0);
  for (const url of fontRequests) expect(new URL(url).host).toBe(new URL(page.url()).host);
}
