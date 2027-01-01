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

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type TransformContext = { environment: { name: string; config: { root: string } } };

export type TransformHandler = (
  this: TransformContext,
  code: string,
  id: string,
  meta: unknown,
) => unknown;

export type TransformCacheOptions = {
  /** The directory entries are kept in, for the context's project. */
  directory: (context: TransformContext) => string;
  /** Everything besides the environment, module and code that the result depends on. */
  salt: string;
  /** Entries no build has asked for this long are removed. */
  lifetimeMs: number;
};

function isMissing(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function prune(directory: string, lifetimeMs: number): Promise<void> {
  await mkdir(directory, { recursive: true });
  const now = Date.now();
  for (const entry of await readdir(directory)) {
    const file = path.join(directory, entry);
    try {
      if (now - (await stat(file)).mtimeMs > lifetimeMs) await rm(file, { force: true });
    } catch (error) {
      // Another build sharing the directory may have removed or renamed it
      if (!isMissing(error)) throw error;
    }
  }
}

async function readEntry(file: string): Promise<{ value: unknown } | undefined> {
  let stored: string;
  try {
    stored = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(stored);
    await utimes(file, new Date(), new Date());
    return { value };
  } catch (error) {
    // A build killed while writing could leave a truncated entry; it is
    // compiled again and replaced
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Write `file` beside itself and rename it into place, so a reader at the same
 * time sees either no file or a complete one, never one still being written.
 */
export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** `transform`, with each result kept on disk under a hash of everything it depends on. */
export function cachedTransform(
  transform: TransformHandler,
  options: TransformCacheOptions,
): TransformHandler {
  const base = createHash('sha256').update(options.salt).update('\0');
  const prepared = new Map<string, Promise<void>>();
  return async function (code, id, meta) {
    const directory = options.directory(this);
    let ready = prepared.get(directory);
    if (ready === undefined) {
      ready = prune(directory, options.lifetimeMs);
      prepared.set(directory, ready);
    }
    await ready;
    const key = base
      .copy()
      .update(this.environment.name)
      .update('\0')
      .update(id)
      .update('\0')
      .update(code)
      .digest('hex');
    const file = path.join(directory, `${key}.json`);
    const entry = await readEntry(file);
    if (entry !== undefined) return entry.value;
    const result = await transform.call(this, code, id, meta);
    await writeFileAtomic(file, JSON.stringify(result ?? null));
    return result;
  };
}
