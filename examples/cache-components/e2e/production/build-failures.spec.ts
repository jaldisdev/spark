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

// What stops a build with cacheComponents, tried on small applications of
// their own, each built from scratch.

import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { expect, test } from '@playwright/test';

const run = promisify(execFile);
const example = path.resolve(import.meta.dirname, '../..');
const binary = path.resolve(example, '../../target/debug/spark');

const LAYOUT = `export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`;

/** Build an application of `files` under `src/app`; what it printed and whether it failed. */
async function build(
  name: string,
  files: Record<string, string>,
  config = '',
): Promise<{ failed: boolean; output: string }> {
  // Inside the example, so its packages are found.
  const root = path.join(example, '.build/failing', name);
  await rm(root, { recursive: true, force: true });
  for (const [file, content] of Object.entries({ 'layout.tsx': LAYOUT, ...files })) {
    const target = path.join(root, 'src/app', file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await writeFile(
    path.join(root, 'spark.config.ts'),
    `export default { cacheComponents: true, ${config} };\n`,
  );
  try {
    const { stdout, stderr } = await run(
      path.join(example, 'node_modules/.bin/spark'),
      ['build', '--verbose'],
      { cwd: root, env: { ...process.env, SPARK_BINARY: binary } },
    );
    return { failed: false, output: stdout + stderr };
  } catch (error) {
    const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string };
    return { failed: true, output: stdout + stderr };
  }
}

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
