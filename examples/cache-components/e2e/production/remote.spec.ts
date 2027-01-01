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
import { keyCount } from '../redis';

test("a 'use cache: remote' result is kept in the shared store", async ({ request }) => {
  const slug = `remote-${String(Date.now())}`;
  const before = await keyCount();
  const stamp = async (): Promise<string> =>
    /<p id="stamp">([^<]*)<\/p>/.exec(await (await request.get(`/remote/${slug}`)).text())?.[1] ??
    '';
  const first = await stamp();
  expect(first).toContain(slug);
  expect(await keyCount()).toBeGreaterThan(before);
  expect(await stamp()).toBe(first);
});
