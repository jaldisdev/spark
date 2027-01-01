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

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { create, packageName, parse } from './create.js';

const versions = { spark: '1.2.3', react: '19.3.1' };

async function scratch(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'create-spark-'));
}

describe('create', () => {
  it('writes an application that depends on this release of Spark', async () => {
    const directory = path.join(await scratch(), 'My App');
    const files = await create({ directory, native: false }, versions);
    expect(files).toContain('src/app/page.tsx');
    expect(files).not.toContain('Cargo.toml');
    const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8')) as {
      name: string;
      dependencies: Record<string, string>;
    };
    expect(manifest.name).toBe('my-app');
    expect(manifest.dependencies['@jaldis/spark']).toBe('^1.2.3');
  });

  it('adds Rust when asked', async () => {
    const directory = path.join(await scratch(), 'native');
    const files = await create({ directory, native: true }, versions);
    expect(files).toEqual(expect.arrayContaining(['Cargo.toml', 'build.rs', 'src/main.rs']));
    expect(await readFile(path.join(directory, 'Cargo.toml'), 'utf8')).toContain(
      'spark-framework = "1.2.3"',
    );
  });

  it('refuses a directory that is not empty', async () => {
    const directory = await scratch();
    await writeFile(path.join(directory, 'notes.txt'), 'mine');
    await expect(create({ directory, native: false }, versions)).rejects.toThrow('is not empty');
  });
});

describe('parse', () => {
  it('reads a directory and --native', () => {
    expect(parse(['app', '--native'])).toEqual({ directory: 'app', native: true });
    expect(() => parse([])).toThrow('Usage');
    expect(() => parse(['app', '--rust'])).toThrow('unknown option --rust');
  });

  it('derives a package name from the directory', () => {
    expect(packageName('./Shop Front')).toBe('shop-front');
  });
});
