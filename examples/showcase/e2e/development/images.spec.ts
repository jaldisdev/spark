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

test('images are resized by the server to what the page needs', async ({ page, request }) => {
  await page.goto('/images');
  for (const id of ['hero', 'thumbnail', 'filled']) {
    const image = page.locator(`#${id}`);
    await expect
      .poll(() =>
        image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0),
      )
      .toBe(true);
    const current = await image.evaluate((element: HTMLImageElement) => element.currentSrc);
    expect(new URL(current).pathname, id).toBe('/_spark/image');
  }

  const thumbnail = await page.locator('#thumbnail').evaluate((element: HTMLImageElement) => ({
    src: element.currentSrc,
    width: element.naturalWidth,
  }));
  expect(thumbnail.width).toBeLessThanOrEqual(256);
  const response = await request.get(thumbnail.src, { headers: { accept: 'image/webp,*/*' } });
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toBe('image/webp');

  const refused = await request.get(
    `/_spark/image?url=${encodeURIComponent(new URL(thumbnail.src).searchParams.get('url') ?? '')}&w=123&q=75`,
  );
  expect(refused.status()).toBe(400);
});
