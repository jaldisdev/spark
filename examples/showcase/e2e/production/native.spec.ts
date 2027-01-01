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

test('route.rs answers without JavaScript', async ({ request }) => {
  const response = await request.get('/api/stats');
  expect(response.headers()['content-type']).toBe('application/json');
  expect(await response.json()).toMatchObject({ answered_by: 'rust' });
});

test('a server component calls a Rust command', async ({ page }) => {
  await page.goto('/native');
  await expect(page.locator('#shout')).toHaveText('RENDERED WITH A RUST COMMAND!');
});

test('route.ts handlers answer beside them', async ({ request }) => {
  expect(await (await request.get('/api/hello/ada')).json()).toEqual({ greeting: 'Hello, ada!' });
});
