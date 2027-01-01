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

// What a server checks as it keeps pages the build did not render, tried on
// a small application of its own.

import { existsSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApplication, freePort, serve, writeApplication } from '../scratch';

test.describe.configure({ timeout: 180_000 });

// Static for the value listed, a hole for every other.
const PAGE = `import { cookies } from '@jaldis/spark/headers';
import { Suspense } from 'react';

export const ensureStatic = 'navigation';

export function generateStaticParams() {
  return [{ slug: 'listed' }];
}

async function Visitor() {
  return <p id="visitor">{(await cookies()).get('visitor')?.value ?? 'stranger'}</p>;
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <main>
      <p id="slug">{slug}</p>
      {slug === 'listed' ? null : (
        <Suspense fallback={<p>Looking you up…</p>}>
          <Visitor />
        </Suspense>
      )}
    </main>
  );
}
`;

test('a value not listed whose page breaks ensureStatic is rendered per request and never kept', async () => {
  const port = await freePort();
  const root = await writeApplication(
    'ensure-unlisted',
    { '[slug]/page.tsx': PAGE },
    `server: { port: ${String(port)} }`,
  );
  const built = await buildApplication(root);
  expect(built.output).not.toContain('must be stored whole');
  expect(built.failed).toBe(false);
  const pages = path.join(root, '.build/production/prerendered/pages');
  expect(existsSync(path.join(pages, 'listed/index.html'))).toBe(true);

  const server = await serve(root, 'start', port);
  try {
    const response = await fetch(`${server.url}/other`);
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/<p id="visitor">stranger<\/p>/);
    await expect
      .poll(server.output, { timeout: 30_000 })
      .toContain(
        "/other must be stored whole, as [slug]/page.tsx exports ensureStatic = 'navigation', but its shell has holes: it waits for cookies()",
      );
    expect(existsSync(path.join(pages, 'other'))).toBe(false);
    // Still rendered per request, not from a page kept in between.
    expect((await fetch(`${server.url}/other`)).status).toBe(200);
  } finally {
    await server.stop();
  }
});
