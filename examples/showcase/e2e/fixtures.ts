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

import { test as base, expect } from '@playwright/test';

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
