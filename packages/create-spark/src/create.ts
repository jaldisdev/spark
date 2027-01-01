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

// Writing a new application.

import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { basic, native, type Template, type Versions } from './templates.js';

export const USAGE = `Usage: pnpm create @jaldis/spark <directory> [--native]

  --native   Add Rust: a Cargo.toml and an example route.rs handler.
`;

/** React's version the framework is built and tested with. */
export const REACT_VERSION = '19.3.1';

export class Refused extends Error {
  override name = 'Refused';
}

export type Options = { directory: string; native: boolean };

export function parse(arguments_: readonly string[]): Options {
  const flags = arguments_.filter((argument) => argument.startsWith('-'));
  const positional = arguments_.filter((argument) => !argument.startsWith('-'));
  const unknown = flags.find((flag) => flag !== '--native');
  if (unknown !== undefined) throw new Refused(`unknown option ${unknown}\n\n${USAGE}`);
  const [directory, ...extra] = positional;
  if (directory === undefined || extra.length > 0) throw new Refused(USAGE);
  return { directory, native: flags.includes('--native') };
}

/** The application's name, as package managers accept it. */
export function packageName(directory: string): string {
  const name = path
    .basename(path.resolve(directory))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+/, '');
  if (name === '') throw new Refused(`${directory} gives no usable package name`);
  return name;
}

async function isEmptyOrMissing(directory: string): Promise<boolean> {
  try {
    return (await readdir(directory)).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

/** Write a new application into `options.directory`, which must be empty. */
export async function create(options: Options, versions: Versions): Promise<string[]> {
  const root = path.resolve(options.directory);
  if (!(await isEmptyOrMissing(root))) {
    throw new Refused(`${options.directory} is not empty; choose a new directory`);
  }
  const name = packageName(options.directory);
  const files: Template = {
    ...basic(name, versions),
    ...(options.native ? native(name, versions) : {}),
  };
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return Object.keys(files).sort();
}
