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

import { commands } from './runtime/commands.js';
import { requestStorage } from './runtime/request.js';
import { lifetimeOf, type CacheLifetimeInput } from './runtime/use-cache.js';

export type { FetchCacheOptions } from './fetch.js';
export type { CacheLifetime } from './config.js';
export { cacheLife, cacheTag, type CacheLifetimeInput } from './runtime/use-cache.js';

function normalize(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  if (trimmed === '') return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/** `null` invalidates at once; seconds serve stale data for at most that long. */
async function invalidate(
  caller: string,
  tags: string[],
  expire: number | null = null,
): Promise<void> {
  await commands(caller).invoke('spark', 'invalidate', [tags, expire]);
}

/** Seconds to serve stale data for, as the server takes them: `null` for none. */
function expireSeconds(profile: string | Pick<CacheLifetimeInput, 'expire'>): number | null {
  const { expire } = lifetimeOf(profile);
  if (expire === 0) return null;
  return expire === Infinity ? Number.MAX_SAFE_INTEGER : Math.ceil(expire);
}

/**
 * Invalidate cached data carrying `tag`, on every instance when the server
 * shares a key-value store. Alone, the next request waits for fresh data.
 * With a profile (`'max'`, `'hours'`) or `{ expire }` in seconds, the data
 * is served stale while it is fetched again, for at most that long.
 */
export function revalidateTag(
  tag: string,
  profile?: string | Pick<CacheLifetimeInput, 'expire'>,
): Promise<void> {
  return invalidate(
    'revalidateTag()',
    [tag],
    profile === undefined ? null : expireSeconds(profile),
  );
}

/**
 * Invalidate cached data carrying `tag` at once, from a server action, so
 * the page it renders next shows what the action changed.
 */
export function updateTag(tag: string): Promise<void> {
  if (requestStorage.getStore()?.phase !== 'action') {
    throw new Error(
      'updateTag() can only be called from a server action; elsewhere, use revalidateTag()',
    );
  }
  return invalidate('updateTag()', [tag]);
}

/**
 * Mark cached data fetched while rendering `path` as stale. With `'layout'`,
 * everything rendered at and below `path` is, including its layouts.
 */
export function revalidatePath(path: string, type: 'page' | 'layout' = 'page'): Promise<void> {
  const tag = type === 'layout' ? `layout:${normalize(path)}` : `path:${normalize(path)}`;
  return invalidate('revalidatePath()', [tag]);
}
