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

// What stops a build with cacheComponents, tried on small applications of
// their own, each built from scratch.

import { expect, test } from '@playwright/test';

import { build, LAYOUT } from '../scratch';

test.describe.configure({ timeout: 120_000 });

test('the time read in a shell fails the build', async () => {
  const result = await build('clock', {
    'page.tsx': 'export default function Page() {\n  return <p>{Date.now()}</p>;\n}\n',
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain('Date.now() was used while rendering the static shell of /');
});

test('revalidate, which cacheComponents replaces, fails the build', async () => {
  const result = await build('revalidate', {
    'page.tsx':
      'export const revalidate = 60;\n\nexport default function Page() {\n  return <p>Hello</p>;\n}\n',
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain('page.tsx exports revalidate, which cacheComponents replaces');
});

test('generateStaticParams that lists nothing fails the build', async () => {
  const result = await build('no-parameters', {
    'page.tsx': 'export default function Page() {\n  return <p>Hello</p>;\n}\n',
    '[slug]/page.tsx':
      'export function generateStaticParams() {\n  return [];\n}\n\nexport default function Page() {\n  return <p>Hello</p>;\n}\n',
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain('returned no parameters');
});

test('a cached function waiting for the request fails the build after prerenderTimeout', async () => {
  const page = `async function echo(query: Promise<Record<string, unknown>>): Promise<string> {
  'use cache';
  return JSON.stringify(await query);
}

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, unknown>> }) {
  return <p>{await echo(searchParams)}</p>;
}
`;
  const started = performance.now();
  const result = await build('waiting', { 'page.tsx': page }, 'prerenderTimeout: 2');
  expect(result.failed).toBe(true);
  expect(result.output).toContain("a 'use cache' function took longer than prerenderTimeout (2 s)");
  expect(result.output).toContain('echo in src/app/page.tsx');
  expect(performance.now() - started).toBeLessThan(60_000);
});

const COOKIE_HOLE = `import { cookies } from '@jaldis/spark/headers';
import { Suspense } from 'react';

async function Visitor() {
  return <p>{(await cookies()).get('visitor')?.value ?? 'stranger'}</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p>Looking you up…</p>}>
      <Visitor />
    </Suspense>
  );
}
`;

test('a hole in a page that must be stored whole fails the build, naming it', async () => {
  const result = await build('ensure-navigation', {
    'page.tsx': `export const ensureStatic = 'navigation';\n\n${COOKIE_HOLE}`,
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain(
    "/ must be stored whole, as page.tsx exports ensureStatic = 'navigation', but its shell has holes: it waits for cookies()",
  );
});

test('an uncached fetch is named as what made the hole', async () => {
  const page = `export const ensureStatic = 'navigation';

export default async function Page() {
  const response = await fetch('http://localhost:9/data');
  return <p>{await response.text()}</p>;
}
`;
  const result = await build('ensure-fetch', { 'page.tsx': page });
  expect(result.failed).toBe(true);
  expect(result.output).toContain('it waits for an uncached fetch of http://localhost:9/data');
});

test('an empty shell under ensureStatic = shell fails the build', async () => {
  const page = `import { headers } from '@jaldis/spark/headers';

export default async function Page() {
  return <p>{(await headers()).get('user-agent')}</p>;
}
`;
  const result = await build('ensure-shell', {
    'layout.tsx': LAYOUT.replace(
      'export default',
      "export const ensureStatic = 'shell';\n\nexport default",
    ),
    'page.tsx': page,
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain('/ has an empty static shell');
  expect(result.output).toContain('(it waits for headers())');
  expect(result.output).toContain(
    "layout.tsx exports ensureStatic = 'shell', which requires a shell",
  );
});

test('a segment weakening the ensureStatic above it fails the build', async () => {
  const result = await build('ensure-weaker', {
    'layout.tsx': LAYOUT.replace(
      'export default',
      "export const ensureStatic = 'navigation';\n\nexport default",
    ),
    'page.tsx': `export const ensureStatic = 'shell';\n\n${COOKIE_HOLE}`,
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain(
    'page.tsx exports ensureStatic = "shell", but layout.tsx above it requires "navigation"',
  );
});

test('an unknown ensureStatic fails the build', async () => {
  const result = await build('ensure-unknown', {
    'page.tsx':
      "export const ensureStatic = 'prefetch';\n\nexport default function Page() {\n  return <p>Hello</p>;\n}\n",
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain(
    "page.tsx exports ensureStatic = \"prefetch\"; it must be 'auto', 'shell', 'navigation' or false",
  );
});

test('ensureStatic together with instant = false fails the build', async () => {
  const result = await build('ensure-instant', {
    'page.tsx': `export const instant = false;\nexport const ensureStatic = 'shell';\n\n${COOKIE_HOLE}`,
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain('page.tsx exports instant = false');
  expect(result.output).toContain("exports ensureStatic = 'shell': remove one of them");
});

test('ensureStatic without cacheComponents fails the build', async () => {
  const result = await build(
    'ensure-without-cache-components',
    {
      'page.tsx':
        "export const ensureStatic = 'shell';\n\nexport default function Page() {\n  return <p>Hello</p>;\n}\n",
    },
    '',
    false,
  );
  expect(result.failed).toBe(true);
  expect(result.output).toContain(
    'page.tsx exports ensureStatic, which needs cacheComponents: true in spark.config.ts',
  );
});

test('false above a static level fails the build', async () => {
  const result = await build('ensure-false-above', {
    'layout.tsx': LAYOUT.replace(
      'export default',
      'export const ensureStatic = false;\n\nexport default',
    ),
    'page.tsx': `export const ensureStatic = 'shell';\n\n${COOKIE_HOLE}`,
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain(
    'page.tsx exports ensureStatic = "shell", but layout.tsx above it exports false: false and a static level cannot be mixed',
  );
});

const SLOT_LAYOUT = `export default function Layout({ children, side }: { children: React.ReactNode; side: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <aside>{side}</aside>
      </body>
    </html>
  );
}
`;

const STATIC_PAGE = 'export default function Page() {\n  return <p>Hello</p>;\n}\n';

test('parallel routes rendered together that export different values fail the build', async () => {
  const result = await build('ensure-slots', {
    'layout.tsx': SLOT_LAYOUT,
    'page.tsx': `export const ensureStatic = 'navigation';\n\n${STATIC_PAGE}`,
    '@side/page.tsx': `export const ensureStatic = 'shell';\n\n${STATIC_PAGE}`,
  });
  expect(result.failed).toBe(true);
  expect(result.output).toContain(
    'page.tsx and @side/page.tsx are rendered together in parallel routes but export different ensureStatic values ("navigation" and "shell")',
  );
});

test('a parallel route that leaves ensureStatic out or exports auto takes the level of the page', async () => {
  const result = await build('ensure-slots-compatible', {
    'layout.tsx': SLOT_LAYOUT,
    'page.tsx': `export const ensureStatic = 'navigation';\n\n${STATIC_PAGE}`,
    '@side/page.tsx': `export const ensureStatic = 'auto';\n\n${STATIC_PAGE}`,
  });
  expect(result.output).not.toContain('ensureStatic');
  expect(result.failed).toBe(false);
});
