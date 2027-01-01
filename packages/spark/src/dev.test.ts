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

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { resolveConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { devRunner } from './dev.js';

describe('devRunner', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'spark-dev-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function clientOptimizeDeps(
    optimizeDeps: { exclude: string[] } | undefined,
  ): Promise<{ entries: unknown; exclude: readonly string[] | undefined }> {
    const runtimeDirectory = path.join(root, 'node_modules', '@jaldis', 'spark', 'dist', 'runtime');
    const config = await resolveConfig(
      {
        root,
        configFile: false,
        logLevel: 'silent',
        ...(optimizeDeps === undefined ? {} : { optimizeDeps }),
        plugins: [
          devRunner({
            runtimeDirectory,
            rscEntry: path.join(runtimeDirectory, 'entry.rsc.js'),
            buildDirectory: path.join(root, '.build'),
          }),
        ],
      },
      'serve',
    );
    const client = config.environments['client'];
    if (client === undefined) throw new Error('No client environment was resolved');
    return { entries: client.optimizeDeps.entries, exclude: client.optimizeDeps.exclude };
  }

  // An application importing `@jaldis/spark/navigation` from an installed
  // package would otherwise get a pre-bundled second router in the browser.
  it("keeps Spark's own package out of the browser's pre-bundled dependencies", async () => {
    const { entries, exclude } = await clientOptimizeDeps(undefined);
    expect(exclude).toContain('@jaldis/spark');
    expect(entries).toEqual(
      expect.arrayContaining(['src/app/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}']),
    );
  });

  it("keeps the application's own exclusions beside Spark's", async () => {
    const { exclude } = await clientOptimizeDeps({ exclude: ['some-package'] });
    expect(exclude).toEqual(expect.arrayContaining(['some-package', '@jaldis/spark']));
  });
});
