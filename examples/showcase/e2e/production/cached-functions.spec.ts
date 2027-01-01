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

import { expect, test, upstreamHits } from '../fixtures';

const text = async (
  request: { get: (url: string) => Promise<{ text: () => Promise<string> }> },
  url: string,
  id: string,
): Promise<string> => {
  const html = await (await request.get(url)).text();
  return (
    new RegExp(`<p id="${id}">([\\s\\S]*?)</p>`).exec(html)?.[1]?.replace(/<!-- -->/g, '') ?? ''
  );
};

test("a 'use cache' function runs once for every request, until its tag is invalidated", async ({
  page,
  request,
}) => {
  await page.goto('/cached-functions');
  const framed = await page.locator('#framed').textContent();
  await page.getByRole('button', { name: 'Refresh the quotes', exact: true }).click();
  // The nested cached component streams in after the rest of the page.
  await expect(page.locator('#framed')).not.toHaveText(framed ?? '');
  const before = await upstreamHits();
  const quotes = await Promise.all(
    Array.from({ length: 6 }, () => text(request, '/cached-functions', 'quote')),
  );
  expect(new Set(quotes).size).toBe(1);
  expect(await upstreamHits()).toBe(before);

  const shown = await page.locator('#quote').textContent();
  await page.getByRole('button', { name: 'Refresh the quotes', exact: true }).click();
  await expect(page.locator('#quote')).not.toHaveText(shown ?? '');
});

test('a cached component keeps its result while the children passed through change', async ({
  request,
}) => {
  const first = await text(request, '/cached-functions?who=ada', 'framed');
  const second = await text(request, '/cached-functions?who=grace', 'framed');
  expect(first).toMatch(/^Hello, framed at frame: tick \d+$/);
  expect(second).toBe(first);
  expect(await text(request, '/cached-functions?who=ada', 'who')).toBe('ada');
  expect(await text(request, '/cached-functions?who=grace', 'who')).toBe('grace');
});

test('a short-lived result is served stale once, then computed again', async ({ request }) => {
  const first = await text(request, '/cached-functions/brief', 'brief');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  // Past its revalidate time: the old result, while it is computed again.
  expect(await text(request, '/cached-functions/brief', 'brief')).toBe(first);
  await expect
    .poll(() => text(request, '/cached-functions/brief', 'brief'), { timeout: 5000 })
    .not.toBe(first);
});

test("'use cache: private' runs once per request and may read cookies", async ({ context }) => {
  // The context's own requests carry its cookies.
  const request = context.request;
  await context.addCookies([{ name: 'visitor', value: 'ada', url: 'http://localhost:3100' }]);
  const visitor = await text(request, '/cached-functions', 'visitor');
  const [left, right] = visitor.split(' / ');
  expect(left).toMatch(/^ada \(run \d+\)$/);
  expect(right).toBe(left);
  expect(await text(request, '/cached-functions', 'visitor')).not.toBe(visitor);
});

test('revalidateTag with a profile serves the old result while it is computed again', async ({
  page,
  request,
}) => {
  await page.goto('/cached-functions');
  const shown = await page.locator('#quote').textContent();
  await page.getByRole('button', { name: 'Refresh the quotes in the background' }).click();
  // The page the action renders still shows the old result.
  await expect(page.locator('#quote')).toHaveText(shown ?? '');
  await expect
    .poll(() => text(request, '/cached-functions', 'quote'), { timeout: 5000 })
    .not.toBe(shown);
});

test('a prerendered page tells browsers how long they may keep it', async ({ request }) => {
  const response = await request.get('/cached-functions/kept', {
    headers: { accept: 'text/x-component' },
  });
  expect(response.headers()['spark-stale']).toBe('120');
});

test("reading the request inside 'use cache' fails", async ({ request }) => {
  const response = await request.get('/cached-functions/refused');
  expect(response.status()).toBe(500);
});
