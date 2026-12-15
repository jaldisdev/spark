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

import { commands } from './runtime/commands.js';

export type { FetchCacheOptions } from './fetch.js';
export type { CacheLifetime } from './config.js';
export { cacheLife, cacheTag, type CacheLifetimeInput } from './runtime/use-cache.js';

function normalize(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  if (trimmed === '') return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

async function invalidate(caller: string, tags: string[]): Promise<void> {
  await commands(caller).invoke('spark', 'invalidate', [tags]);
}

/**
 * Mark cached data carrying `tag` as stale, on every instance when the
 * server shares a key-value store.
 */
export function revalidateTag(tag: string): Promise<void> {
  return invalidate('revalidateTag()', [tag]);
}

/**
 * Mark cached data fetched while rendering `path` as stale. With `'layout'`,
 * everything rendered at and below `path` is, including its layouts.
 */
export function revalidatePath(path: string, type: 'page' | 'layout' = 'page'): Promise<void> {
  const tag = type === 'layout' ? `layout:${normalize(path)}` : `path:${normalize(path)}`;
  return invalidate('revalidatePath()', [tag]);
}
