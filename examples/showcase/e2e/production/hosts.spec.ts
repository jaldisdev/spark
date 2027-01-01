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

// Browsers resolve *.localhost to this machine.
test('a configured host is answered by its own tree, on the client too', async ({
  page,
  documents,
}) => {
  await page.goto('http://docs.localhost:3100/');
  await expect(page.getByRole('heading', { name: 'Spark docs' })).toBeVisible();
  // The tree has its own root layout: nothing of the default site's.
  await expect(page.getByText('Spark demo')).toHaveCount(0);
  await page.getByRole('link', { name: 'Installing' }).click();
  await expect(page.getByRole('heading', { name: 'Docs: guide / install' })).toBeVisible();
  expect(documents()).toBe(1);

  await page.goto('http://localhost:3100/about');
  await expect(page.getByRole('heading', { name: 'About this demo' })).toBeVisible();
});
