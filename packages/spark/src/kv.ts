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

export type SetOptions = {
  /** Seconds until the value expires. Without it, the value stays. */
  ttl?: number;
};

/**
 * The application's key-value store: Redis shared by every instance when the
 * server has one (`spark start --kv`), otherwise this instance's memory.
 * Values are stored as JSON.
 */
export const kv = {
  /**
   * The value at `key`, or `undefined`. `T` is what the caller expects to
   * have stored; it is not checked.
   */
  async get<T = unknown>(key: string): Promise<T | undefined> {
    const text = await commands('kv.get()').invoke('kv', 'get', [key]);
    if (text === null) return undefined;
    if (typeof text !== 'string') throw new Error(`kv.get(): the store answered ${typeof text}`);
    return JSON.parse(text) as T;
  },

  async set(key: string, value: unknown, options: SetOptions = {}): Promise<void> {
    const text = JSON.stringify(value) as string | undefined;
    if (text === undefined)
      throw new Error(`kv.set(): the value for ${key} cannot be stored as JSON`);
    await commands('kv.set()').invoke('kv', 'set', [key, text, options.ttl ?? null]);
  },

  /** Remove `key`, telling whether it was there. */
  async delete(key: string): Promise<boolean> {
    return (await commands('kv.delete()').invoke('kv', 'delete', [key])) === true;
  },
};
