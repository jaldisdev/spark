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

// Every production build is a release of its own under `.build/releases/`,
// and `.build/production` is a symbolic link to the current one. A running
// server keeps the release it started with, whatever is built after it.

import { lstat, mkdir, readdir, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';

/** Set by `spark build`: the release to build into, published by the command afterwards. */
export const RELEASE_VARIABLE = 'SPARK_RELEASE';

/** How many releases stay on disk, the current one included. */
const KEPT_RELEASES = 5;

export function newReleaseId(): string {
  const time = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return `${time}-${Math.random().toString(16).slice(2, 8)}`;
}

export function releaseDirectory(buildDirectory: string, id: string): string {
  return path.join(buildDirectory, 'releases', id);
}

async function kind(file: string): Promise<'link' | 'directory' | 'other' | 'missing'> {
  try {
    const status = await lstat(file);
    if (status.isSymbolicLink()) return 'link';
    return status.isDirectory() ? 'directory' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

/**
 * Make release `id` the current one, atomically: a new link is renamed over
 * `production`, so it never points nowhere. Older releases beyond the last
 * few are removed.
 */
export async function publishRelease(buildDirectory: string, id: string): Promise<void> {
  const production = path.join(buildDirectory, 'production');
  // Before releases, `production` was a directory; it becomes one of them.
  if ((await kind(production)) === 'directory') {
    // Named like the others, so it is pruned in turn.
    const kept = releaseDirectory(buildDirectory, `${newReleaseId()}-earlier`);
    await mkdir(path.dirname(kept), { recursive: true });
    await rename(production, kept);
  }
  const temporary = path.join(buildDirectory, `.production-${id}`);
  await symlink(path.join('releases', id), temporary);
  await rename(temporary, production);
  await prune(buildDirectory, id);
}

async function prune(buildDirectory: string, current: string): Promise<void> {
  const releases = path.join(buildDirectory, 'releases');
  const ids = (await readdir(releases)).filter((name) => !name.startsWith('.')).sort();
  const old = ids
    .filter((name) => name !== current)
    .slice(0, Math.max(0, ids.length - KEPT_RELEASES));
  for (const id of old) {
    await rm(path.join(releases, id), { recursive: true, force: true });
  }
}
