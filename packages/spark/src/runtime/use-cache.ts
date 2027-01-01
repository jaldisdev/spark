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

// What `'use cache'` functions become: the compiler wraps each in
// `cacheFunction`, which keeps its result in the server's data cache under
// its arguments, for as long as `cacheLife` says and until a `cacheTag` tag
// is invalidated.

import {
  createClientTemporaryReferenceSet,
  createFromReadableStream,
  createTemporaryReferenceSet,
  decodeReply,
  encodeReply,
  renderToReadableStream,
} from '@vitejs/plugin-rsc/rsc';

import {
  BUILT_IN_CACHE_PROFILES,
  type CacheLifetime,
  type WrittenCacheLifetime,
} from '../config.js';
import { commands } from './commands.js';
import type { CachedEntry } from './plan.js';
import {
  cacheScopeStorage,
  requestStorage,
  unguarded,
  type CacheScope,
  type RequestStore,
} from './request.js';

/** A lifetime as `cacheLife` takes it: fields left out come from `default`. */
export type CacheLifetimeInput = Partial<CacheLifetime>;

type WrittenProfiles = Record<string, WrittenCacheLifetime>;

declare const __SPARK_CACHE_LIFE__: WrittenProfiles | undefined;

function fromWritten(written: WrittenProfiles): Record<string, CacheLifetime> {
  return Object.fromEntries(
    Object.entries(written).map(([name, lifetime]) => [
      name,
      {
        stale: lifetime.stale ?? Infinity,
        revalidate: lifetime.revalidate ?? Infinity,
        expire: lifetime.expire ?? Infinity,
      },
    ]),
  );
}

// The build defines the application's profiles, built-in ones included;
// without the build (in unit tests) the built-in ones apply.
const PROFILES: Readonly<Record<string, CacheLifetime>> =
  typeof __SPARK_CACHE_LIFE__ === 'undefined'
    ? BUILT_IN_CACHE_PROFILES
    : fromWritten(__SPARK_CACHE_LIFE__);

function defaultLifetime(): CacheLifetime {
  const lifetime = PROFILES['default'] ?? BUILT_IN_CACHE_PROFILES['default'];
  if (lifetime === undefined) throw new Error('the default cache profile is missing');
  return lifetime;
}

/** Each field the shorter of the two. */
function shortest(left: CacheLifetime | undefined, right: CacheLifetime): CacheLifetime {
  if (left === undefined) return right;
  return {
    stale: Math.min(left.stale, right.stale),
    revalidate: Math.min(left.revalidate, right.revalidate),
    expire: Math.min(left.expire, right.expire),
  };
}

/** A profile's or an object's lifetime, checked; fields left out come from `default`. */
export function lifetimeOf(profile: string | CacheLifetimeInput): CacheLifetime {
  if (typeof profile === 'string') {
    const named = PROFILES[profile];
    if (named === undefined) {
      throw new Error(
        `cacheLife('${profile}'): there is no such profile; add it to cacheLife in spark.config.ts (known: ${Object.keys(PROFILES).join(', ')})`,
      );
    }
    return named;
  }
  const lifetime = { ...defaultLifetime(), ...profile };
  for (const [field, value] of Object.entries(lifetime)) {
    if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
      throw new Error(`cacheLife(): ${field} must be a number of seconds, at least 0`);
    }
  }
  if (lifetime.expire <= lifetime.revalidate && lifetime.expire !== Infinity) {
    throw new Error(
      `cacheLife(): expire (${String(lifetime.expire)}) must be longer than revalidate (${String(lifetime.revalidate)})`,
    );
  }
  return lifetime;
}

function scopeFor(caller: string): CacheScope {
  const scope = cacheScopeStorage.getStore();
  if (scope === undefined) {
    throw new Error(`${caller} can only be called inside a 'use cache' function`);
  }
  return scope;
}

/**
 * How long the result of the `'use cache'` function calling it lasts: a
 * profile's name (`'hours'`, or one from `cacheLife` in spark.config.ts) or
 * the seconds themselves. Called more than once, the shortest of each wins.
 */
export function cacheLife(profile: string | CacheLifetimeInput): void {
  const scope = scopeFor('cacheLife()');
  scope.explicit = shortest(scope.explicit, lifetimeOf(profile));
}

const MAX_TAGS = 128;
const MAX_TAG_LENGTH = 256;

/** Tags whose invalidation (`revalidateTag`) also invalidates this result. */
export function cacheTag(...tags: string[]): void {
  const scope = scopeFor('cacheTag()');
  for (const tag of tags) {
    if (tag.length > MAX_TAG_LENGTH) {
      console.warn(
        `cacheTag(): a tag longer than ${String(MAX_TAG_LENGTH)} characters is left out: ${tag.slice(0, 40)}…`,
      );
      continue;
    }
    if (scope.tags.size >= MAX_TAGS && !scope.tags.has(tag)) {
      console.warn(
        `cacheTag(): a result carries at most ${String(MAX_TAGS)} tags; ${tag} is left out`,
      );
      continue;
    }
    scope.tags.add(tag);
  }
}

/**
 * What a scope settled on: its own `cacheLife` if it called it, otherwise
 * `default` shortened by what it called.
 */
function settledLifetime(scope: CacheScope): CacheLifetime {
  return scope.explicit ?? shortest(scope.inner, defaultLifetime());
}

/** Hand what a cached result settled on to whatever is around it. */
function propagate(
  lifetime: CacheLifetime,
  tags: Iterable<string>,
  store: RequestStore | undefined,
): void {
  const outer = cacheScopeStorage.getStore();
  if (outer !== undefined) {
    outer.inner = shortest(outer.inner, lifetime);
    for (const tag of tags) outer.tags.add(tag);
    return;
  }
  if (store === undefined) return;
  // A prerendered page goes stale with the data it shows.
  for (const tag of tags) store.tags.add(tag);
  if (lifetime.stale !== Infinity) store.stale = Math.min(store.stale ?? Infinity, lifetime.stale);
  if (lifetime.revalidate !== Infinity) {
    store.revalidate = Math.min(store.revalidate ?? Infinity, lifetime.revalidate);
  }
}

type WireEntry = CachedEntry;

type Lookup =
  | { kind: 'fresh'; response: WireEntry }
  | { kind: 'stale'; response: WireEntry; refresh: boolean }
  | { kind: 'miss'; lease: boolean };

const LIFETIME_HEADER = 'spark-cache-life';
const TAGS_HEADER = 'spark-cache-tags';

function invoke(command: string, request: unknown): Promise<unknown> {
  return commands("'use cache'").invoke('spark', command, [request]);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

const strictText = new TextDecoder('utf-8', { fatal: true });

/** Bytes as text where they are UTF-8, as base64 where not. */
export function encodeBody(bytes: Uint8Array): Pick<WireEntry, 'body' | 'encoding'> {
  try {
    return { body: strictText.decode(bytes), encoding: 'text' };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { body: toBase64(bytes), encoding: 'base64' };
  }
}

/** The bytes `encodeBody` wrote. */
export function bodyOf(entry: Pick<WireEntry, 'body' | 'encoding'>): Uint8Array<ArrayBuffer> {
  return entry.encoding === 'text' ? new TextEncoder().encode(entry.body) : fromBase64(entry.body);
}

/** Seconds for the server: `null` stands for never. */
function seconds(value: number): number | null {
  return value === Infinity ? null : Math.floor(value);
}

function header(entry: WireEntry, name: string): string | undefined {
  return entry.headers.find(([key]) => key === name)?.[1];
}

/** The lifetime and tags a stored result settled on, written beside it. */
function settledOf(entry: WireEntry): { lifetime: CacheLifetime; tags: string[] } {
  const written = JSON.parse(header(entry, LIFETIME_HEADER) ?? 'null') as {
    stale: number | null;
    revalidate: number | null;
    expire: number | null;
  } | null;
  const tags = JSON.parse(header(entry, TAGS_HEADER) ?? '[]') as string[];
  const lifetime =
    written === null
      ? defaultLifetime()
      : {
          stale: written.stale ?? Infinity,
          revalidate: written.revalidate ?? Infinity,
          expire: written.expire ?? Infinity,
        };
  return { lifetime, tags };
}

async function digest(parts: readonly (string | Uint8Array<ArrayBuffer>)[]): Promise<string> {
  const encoder = new TextEncoder();
  const chunks = parts.map((part) => (typeof part === 'string' ? encoder.encode(part) : part));
  const length = chunks.reduce((sum, chunk) => sum + chunk.length + 1, 0);
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length + 1;
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', joined));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The arguments as React sends action arguments, as text for the key. */
async function argumentParts(
  encoded: string | FormData,
): Promise<(string | Uint8Array<ArrayBuffer>)[]> {
  if (typeof encoded === 'string') return [encoded];
  const parts: (string | Uint8Array<ArrayBuffer>)[] = [];
  for (const [name, value] of encoded) {
    parts.push(name);
    parts.push(typeof value === 'string' ? value : new Uint8Array(await value.arrayBuffer()));
  }
  return parts;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.length;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

export type CacheKind = 'default' | 'remote' | 'private';

type Computed = { bytes: Uint8Array<ArrayBuffer>; lifetime: CacheLifetime; tags: string[] };

/**
 * Run the function in a scope of its own and render what it returns as a
 * server component payload, for keeping. The arguments arrive as they were
 * encoded, so what passes through (`children`) stays a reference.
 */
async function compute(
  directive: string,
  run: (...parameters: unknown[]) => Promise<unknown>,
  encoded: string | FormData,
): Promise<Computed> {
  const scope: CacheScope = {
    kind: 'shared',
    directive,
    explicit: undefined,
    inner: undefined,
    tags: new Set(),
  };
  // Calls into React and its bundler are framework work, which static
  // shells do not guard.
  const temporaryReferences = unguarded(() => createTemporaryReferenceSet());
  const bytes = await cacheScopeStorage.run(scope, async () => {
    const parameters = await unguarded(() => decodeReply(encoded, { temporaryReferences }));
    const result = await run(...parameters);
    let failure: unknown;
    const stream = unguarded(() =>
      renderToReadableStream(result, {
        temporaryReferences,
        onError(error: unknown) {
          failure ??= error;
        },
      }),
    );
    const collected = await collect(stream);
    // A result that failed to render in part is not kept: the error
    // reaches the caller instead.
    if (failure instanceof Error) throw failure;
    if (failure !== undefined) {
      throw new Error(`a '${directive}' result failed to render`, { cause: failure });
    }
    return collected;
  });
  return { bytes, lifetime: settledLifetime(scope), tags: [...scope.tags] };
}

function decode(
  bytes: Uint8Array,
  temporaryReferences: ReturnType<typeof createClientTemporaryReferenceSet>,
): Promise<unknown> {
  return unguarded(() => createFromReadableStream(streamOf(bytes), { temporaryReferences }));
}

/** A computed result as it is kept, with what it settled on beside it. */
function entryOf(computed: Computed): WireEntry {
  return {
    status: 200,
    headers: [
      [
        LIFETIME_HEADER,
        JSON.stringify({
          stale: seconds(computed.lifetime.stale),
          revalidate: seconds(computed.lifetime.revalidate),
          expire: seconds(computed.lifetime.expire),
        }),
      ],
      [TAGS_HEADER, JSON.stringify(computed.tags)],
    ],
    ...encodeBody(computed.bytes),
  };
}

async function keep(key: string, store: 'kv' | null, computed: Computed): Promise<void> {
  const entry = entryOf(computed);
  await invoke('cachePut', {
    key,
    store,
    response: entry,
    settled: {
      revalidate: seconds(computed.lifetime.revalidate),
      expire: seconds(computed.lifetime.expire),
      tags: computed.tags,
    },
  });
}

/** Compute under the lease and keep the result; the lease is given back if that fails. */
async function computeAndKeep(
  key: string,
  store: 'kv' | null,
  directive: string,
  run: (...parameters: unknown[]) => Promise<unknown>,
  encoded: string | FormData,
): Promise<Computed> {
  let computed: Computed;
  try {
    computed = await compute(directive, run, encoded);
  } catch (error) {
    await invoke('cacheRelease', { key, store });
    throw error;
  }
  await keep(key, store, computed);
  return computed;
}

async function privateCall(
  id: string,
  run: (...parameters: unknown[]) => Promise<unknown>,
  parameters: unknown[],
): Promise<unknown> {
  const outer = cacheScopeStorage.getStore();
  if (outer?.kind === 'shared') {
    throw new Error(
      `a 'use cache: private' function is called inside a '${outer.directive}' function, whose result is shared by every request`,
    );
  }
  const store = requestStorage.getStore();
  const scope: CacheScope = {
    kind: 'private',
    directive: 'use cache: private',
    explicit: undefined,
    inner: undefined,
    tags: new Set(),
  };
  const call = async (): Promise<unknown> => {
    const result = await cacheScopeStorage.run(scope, () => run(...parameters));
    // Kept nowhere on the server, a private result still bounds how long
    // browsers may keep the page.
    propagate({ ...settledLifetime(scope), revalidate: Infinity, expire: Infinity }, [], store);
    return result;
  };
  if (store === undefined) return call();
  let key: string;
  try {
    key = await digest([id, ...(await argumentParts(await encodeReply(parameters)))]);
  } catch (error) {
    // Arguments React cannot encode (an element passed through, say) leave
    // nothing to tell calls apart by: each runs on its own.
    if (!(error instanceof Error)) throw error;
    return call();
  }
  const known = store.privateResults.get(key);
  if (known !== undefined) return known;
  const result = call();
  store.privateResults.set(key, result);
  return result;
}

/**
 * Call the `'use cache'` function `run` with `parameters`, through the
 * cache. `id` identifies the function and its code.
 */
export async function cacheFunction(
  id: string,
  kind: CacheKind,
  run: (...parameters: unknown[]) => Promise<unknown>,
  parameters: unknown[],
): Promise<unknown> {
  if (kind === 'private') return privateCall(id, run, parameters);
  // A shell's render waits for its cached functions before it cuts the holes.
  const pending = requestStorage.getStore()?.pendingCache;
  pending?.set(id, (pending.get(id) ?? 0) + 1);
  try {
    return await sharedCall(id, kind, run, parameters);
  } finally {
    const left = (pending?.get(id) ?? 1) - 1;
    if (left === 0) pending?.delete(id);
    else pending?.set(id, left);
  }
}

async function sharedCall(
  id: string,
  kind: 'default' | 'remote',
  run: (...parameters: unknown[]) => Promise<unknown>,
  parameters: unknown[],
): Promise<unknown> {
  const directive = kind === 'remote' ? 'use cache: remote' : 'use cache';
  const outer = cacheScopeStorage.getStore();
  if (outer?.kind === 'private' && kind === 'remote') {
    throw new Error(
      `a 'use cache: remote' function is called inside a 'use cache: private' one; call it outside and pass its result in`,
    );
  }
  const request = requestStorage.getStore();
  const clientReferences = unguarded(() => createClientTemporaryReferenceSet());
  const encoded = await unguarded(() =>
    encodeReply(parameters, { temporaryReferences: clientReferences }),
  );
  // Outside a request (a page rendered while building, say) nothing is kept.
  if (request === undefined) {
    const computed = await compute(directive, run, encoded);
    return decode(computed.bytes, clientReferences);
  }
  const dimensions = Object.entries(request.dimensions)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  const key = `use-cache ${kind} ${id} ${await digest([dimensions, ...(await argumentParts(encoded))])}`;
  const store = kind === 'remote' ? 'kv' : null;
  // A shell cannot depend on dimensions (reading them is a hole), so its
  // snapshot keeps results apart by everything else.
  const snapshotKey = `use-cache ${kind} ${id} ${await digest(await argumentParts(encoded))}`;
  if (!request.shell) {
    const kept = request.cacheSnapshot.get(snapshotKey);
    if (kept !== undefined) {
      const { lifetime, tags } = settledOf(kept);
      propagate(lifetime, tags, request);
      return decode(bodyOf(kept), clientReferences);
    }
  }

  let lookup: Lookup;
  try {
    // The server answers in the shape `Lookup` describes.
    lookup = (await invoke('cacheLookup', { key, store, revalidate: null, tags: [] })) as Lookup;
  } catch (error) {
    // A cache that cannot be reached must not take the page down with it.
    console.error(
      `the data cache could not be read; running the '${directive}' function directly:`,
      error,
    );
    lookup = { kind: 'miss', lease: false };
  }

  // A shell is kept until it goes stale itself: it is built from fresh
  // results, not from stale ones served while they are computed again.
  if (request.shell && lookup.kind === 'stale') {
    lookup = { kind: 'miss', lease: lookup.refresh };
  }

  switch (lookup.kind) {
    case 'fresh':
    case 'stale': {
      if (lookup.kind === 'stale' && lookup.refresh) {
        // Served stale now; the next caller gets what this computes.
        const refreshing = computeAndKeep(key, store, directive, run, encoded);
        void refreshing.catch((error: unknown) => {
          console.error(`refreshing a cached '${directive}' result failed:`, error);
        });
      }
      const { lifetime, tags } = settledOf(lookup.response);
      propagate(lifetime, tags, request);
      if (request.shell) request.cacheSnapshot.set(snapshotKey, lookup.response);
      return decode(bodyOf(lookup.response), clientReferences);
    }
    case 'miss': {
      const computed = lookup.lease
        ? await computeAndKeep(key, store, directive, run, encoded)
        : await compute(directive, run, encoded);
      propagate(computed.lifetime, computed.tags, request);
      if (request.shell) request.cacheSnapshot.set(snapshotKey, entryOf(computed));
      return decode(computed.bytes, clientReferences);
    }
  }
}

/** `run` as the compiler leaves a `'use cache'` function: called through the cache. */
export function cachedFunction(
  id: string,
  kind: CacheKind,
  run: (...parameters: unknown[]) => Promise<unknown>,
): (...parameters: unknown[]) => Promise<unknown> {
  return (...parameters) => cacheFunction(id, kind, run, parameters);
}
