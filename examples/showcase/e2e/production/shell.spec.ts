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

import { expect, test } from '../fixtures';

// SPIKE (phase 8): a page served as its static shell, then resumed.
test('a shell is resumed with what reads the request, and hydrates', async ({ page, context }) => {
  await context.addCookies([{ name: 'visitor', value: 'ada', url: 'http://localhost:3100' }]);
  const response = await context.request.get('/shell');
  const html = await response.text();
  // The shell carries the cached part and the fallback; the rest fills the hole.
  expect(html).toContain('Looking you up…');
  expect(html).toMatch(/Edition of \d{4}-/);
  expect(html).toContain('ada');

  await page.goto('/shell');
  await expect(page.locator('#visitor')).toHaveText('Welcome, ada');
  await page.getByRole('button', { name: 'Clicked 0' }).click();
  await expect(page.getByRole('button', { name: 'Clicked 1' })).toBeVisible();
});
