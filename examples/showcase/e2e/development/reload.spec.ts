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

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, test } from '@playwright/test';

const page = path.resolve(import.meta.dirname, '../../src/app/default/page.tsx');

test('editing a server component updates the open page and keeps client state', async ({
  page: browser,
}) => {
  const original = await readFile(page, 'utf8');
  try {
    await browser.goto('/');
    const counter = browser.getByRole('button', { name: /Clicked/ });
    await counter.click();
    await expect(counter).toHaveText('Clicked 2 times');

    await writeFile(page, original.replace('Hello from Spark', 'Hello from an edit'));
    await expect(browser.getByRole('heading', { name: 'Hello from an edit' })).toBeVisible();
    await expect(counter).toHaveText('Clicked 2 times');
  } finally {
    await writeFile(page, original);
  }
});
