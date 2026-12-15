//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026 Jaldis B.V.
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

const text = async (
  request: { get: (url: string) => Promise<{ text: () => Promise<string> }> },
  url: string,
): Promise<string> =>
  /<p id="now">([^<]*)<\/p>/.exec(await (await request.get(url)).text())?.[1] ?? '';

test('what follows connection() is per request, in a hole of the shell', async ({ request }) => {
  expect(existsSync('.build/production/prerendered/pages/now/shell.json')).toBe(true);
  const first = await text(request, '/now');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await text(request, '/now');
  expect(first).toMatch(/^\d{4}-/);
  expect(second).not.toBe(first);
});

test('a page that may wait for the request has an empty shell and still works', async ({
  page,
  context,
}) => {
  await context.addCookies([{ name: 'visitor', value: 'ada', url: 'http://localhost:3200' }]);
  await page.goto('/blocked');
  await expect(page.locator('#who')).toHaveText('ada');
});
