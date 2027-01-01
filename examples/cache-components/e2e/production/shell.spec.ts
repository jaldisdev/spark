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

import { existsSync } from 'node:fs';

import { expect, test } from '../fixtures';

const started = new Date();

test('the build keeps the static shell of a page with holes', () => {
  const page = '.build/production/prerendered/pages/shell';
  expect(existsSync(`${page}/shell.json`)).toBe(true);
  expect(existsSync(`${page}/index.html`)).toBe(false);
});

test('the shell arrives at once, and the holes follow', async () => {
  // From before the request: the shell goes out ahead of the page's metadata
  // (300 ms) and its hole (400 ms).
  const sent = performance.now();
  const response = await fetch('http://localhost:3200/shell', {
    headers: { cookie: 'visitor=ada' },
  });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('the page has no body');
  const first = await reader.read();
  const firstAfter = performance.now() - sent;
  const shell = new TextDecoder().decode(first.value);
  expect(shell).toContain('Looking you up…');
  expect(shell).not.toContain('Welcome, ada');
  let rest = '';
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    rest += new TextDecoder().decode(chunk.value);
  }
  expect(rest).toContain('Welcome, <!-- -->ada');
  expect(performance.now() - sent).toBeGreaterThan(400);
  expect(firstAfter).toBeLessThan(300);
});

test('a resumed page keeps what the shell was built with, and hydrates', async ({
  page,
  context,
}) => {
  await context.addCookies([{ name: 'visitor', value: 'ada', url: 'http://localhost:3200' }]);
  await page.goto('/shell');
  await expect(page.locator('#visitor')).toHaveText('Welcome, ada');
  // Cached while the build rendered the shell, before this server started:
  // the request renders it from the shell's snapshot, so the page agrees.
  const edition = (await page.locator('#edition').textContent()) ?? '';
  const built = new Date(edition.replace('Edition of ', ''));
  expect(built.getTime()).toBeLessThan(started.getTime());
  await page.getByRole('button', { name: 'Clicked 0' }).click();
  await expect(page.getByRole('button', { name: 'Clicked 1' })).toBeVisible();
});

test('a navigation to a page with holes gets its whole payload', async ({ context }) => {
  await context.addCookies([{ name: 'visitor', value: 'ada', url: 'http://localhost:3200' }]);
  const response = await context.request.get('/shell', {
    headers: { accept: 'text/x-component' },
  });
  expect(response.status()).toBe(200);
  expect(await response.text()).toContain('ada');
});

test('an invalidated shell is served while it is built again', async ({ page, request }) => {
  const edition = async (): Promise<{ text: string; cache: string | undefined }> => {
    const response = await request.get('/shell');
    const html = await response.text();
    return {
      text: /<p id="edition">([^<]*)<\/p>/.exec(html)?.[1] ?? '',
      cache: response.headers()['spark-cache'],
    };
  };
  const before = await edition();
  expect(before.cache).toBe('HIT');

  await page.goto('/shell');
  await page.getByRole('button', { name: 'New edition' }).click();
  await expect(page.locator('#edition')).not.toHaveText(before.text);

  // The old shell, still whole and consistent, while a new one is built.
  const stale = await edition();
  expect(stale).toEqual({ text: before.text, cache: 'STALE' });

  await expect.poll(edition, { timeout: 5000 }).toEqual({
    text: expect.not.stringMatching(before.text) as unknown as string,
    cache: 'HIT',
  });
});
