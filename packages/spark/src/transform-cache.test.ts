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

import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { cachedTransform, type TransformContext } from './transform-cache.js';

const CONTEXT: TransformContext = { environment: { name: 'client', config: { root: '/' } } };

async function temporaryDirectory(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'spark-transform-cache-'));
}

describe('cachedTransform', () => {
  it('keeps a result and returns it for the same input', async () => {
    const directory = await temporaryDirectory();
    let calls = 0;
    const transform = cachedTransform(
      () => {
        calls += 1;
        return { code: 'compiled' };
      },
      { directory: () => directory, salt: 'test', lifetimeMs: 60_000 },
    );
    expect(await transform.call(CONTEXT, 'source', '/a.tsx', {})).toEqual({ code: 'compiled' });
    expect(await transform.call(CONTEXT, 'source', '/a.tsx', {})).toEqual({ code: 'compiled' });
    expect(calls).toBe(1);
  });

  it('does not fail when transforms of the same input overlap', async () => {
    const directory = await temporaryDirectory();
    // Large enough that writing an entry takes several steps
    const result = { code: 'x'.repeat(8 * 1024 * 1024) };
    const options = { directory: () => directory, salt: 'test', lifetimeMs: 60_000 };
    const transform = cachedTransform(() => Promise.resolve(result), options);
    const calls = Array.from({ length: 24 }, async (_, index) => {
      await new Promise((resolve) => setTimeout(resolve, index));
      return transform.call(CONTEXT, 'source', '/a.tsx', {});
    });
    for (const value of await Promise.all(calls)) expect(value).toEqual(result);
    expect((await readdir(directory)).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  });

  it('compiles again when an entry is empty or truncated', async () => {
    const directory = await temporaryDirectory();
    let calls = 0;
    const options = { directory: () => directory, salt: 'test', lifetimeMs: 60_000 };
    const transform = cachedTransform(() => {
      calls += 1;
      return { code: 'compiled' };
    }, options);
    await transform.call(CONTEXT, 'source', '/a.tsx', {});
    const [entry] = await readdir(directory);
    if (entry === undefined) throw new Error('no entry was written');
    for (const stored of ['', '{"code":"comp']) {
      await writeFile(path.join(directory, entry), stored);
      expect(await transform.call(CONTEXT, 'source', '/a.tsx', {})).toEqual({ code: 'compiled' });
    }
    expect(calls).toBe(3);
  });
});
