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

// The page has a problem on purpose, so the fixture that fails tests on
// browser errors is not used here.
import { expect, test, type Page } from '@playwright/test';

import { freePort, serve, writeApplication } from '../scratch';

function overlayText(page: Page, selector: string): Promise<string | null> {
  return page.evaluate(
    (selector) =>
      document.querySelector('spark-dev-overlay')?.shadowRoot?.querySelector(selector)
        ?.textContent ?? null,
    selector,
  );
}

test('an empty static shell shows in the overlay while developing', async ({ page }) => {
  await page.goto('/unwrapped');
  await expect(page.locator('#agent')).toContainText('Hello');
  await expect
    .poll(() => overlayText(page, '.exception-value'))
    .toContain('/unwrapped has an empty static shell');
});

test('a page whose shell is fine shows no overlay', async ({ page }) => {
  await page.goto('/shell');
  await expect(page.locator('#visitor')).toBeVisible();
  await page.waitForTimeout(500);
  expect(await overlayText(page, '.trigger')).toBeNull();
});

test('a page breaking its ensureStatic shows in the overlay while developing', async ({ page }) => {
  test.setTimeout(180_000);
  const root = await writeApplication('ensure-development', {
    'page.tsx': `import { cookies } from '@jaldis/spark/headers';
import { Suspense } from 'react';

export const ensureStatic = 'navigation';

async function Visitor() {
  return <p id="visitor">{(await cookies()).get('visitor')?.value ?? 'stranger'}</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p>Looking you up…</p>}>
      <Visitor />
    </Suspense>
  );
}
`,
  });
  const server = await serve(root, 'dev', await freePort());
  try {
    await page.goto(server.url);
    await expect(page.locator('#visitor')).toHaveText('stranger');
    await expect
      .poll(() => overlayText(page, '.exception-value'))
      .toContain("/ must be stored whole, as page.tsx exports ensureStatic = 'navigation'");
  } finally {
    await server.stop();
  }
});
