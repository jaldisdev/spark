#!/usr/bin/env node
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

// `pnpm create @jaldis/spark <directory> [--native]`

import { readFile } from 'node:fs/promises';

import { create, parse, REACT_VERSION, Refused } from './create.js';

async function ownVersion(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version?: unknown };
  if (typeof manifest.version !== 'string') throw new Error('this package has no version');
  return manifest.version;
}

async function main(): Promise<void> {
  const options = parse(process.argv.slice(2));
  // Spark's packages are released together, at one version.
  const versions = { spark: await ownVersion(), react: REACT_VERSION };
  const files = await create(options, versions);
  console.log(`Created ${options.directory} with ${String(files.length)} files.\n`);
  console.log(`  cd ${options.directory}`);
  console.log('  pnpm install');
  console.log('  pnpm dev\n');
  if (options.native) {
    console.log('The Rust code builds with cargo; you need a Rust toolchain (stable).');
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof Refused) {
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
}
