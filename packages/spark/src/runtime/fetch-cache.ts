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

import type { FetchCacheOptions } from '../fetch.js';
import { commands } from './commands.js';
import { cacheScopeStorage, hole, requestStorage, uncachedInShell } from './request.js';

type Upstream = (request: Request) => Promise<Response>;

type WireResponse = {
  status: number;
  headers: [string, string][];
  body: string;
  encoding: 'text' | 'base64';
};

type Lookup =
  | { kind: 'fresh'; response: WireResponse }
  | { kind: 'stale'; response: WireResponse; refresh: boolean }
  | { kind: 'miss'; lease: boolean };

/** Request headers a response may vary on, and so part of what identifies it. */
const VARYING_HEADERS = ['accept', 'accept-language'];
/** Headers that make a response personal unless the caller says otherwise. */
const CREDENTIALS = ['authorization', 'cookie'];
/** Headers that describe the body as it travelled, not as it is kept. */
const TRANSFER_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding']);

type Policy = { key: string; revalidate: number | null; options: FetchCacheOptions };

/** Whether and how a fetch may be cached; `undefined` sends it to the network. */
export function policyFor(
  request: Request,
  options: FetchCacheOptions | undefined,
  dimensions: Readonly<Record<string, string>> = {},
): Policy | undefined {
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
  if (request.cache === 'no-store' || options?.revalidate === 0) return undefined;
  let revalidate: number | null;
  if (typeof options?.revalidate === 'number') {
    revalidate = options.revalidate;
  } else if (options?.revalidate === false || request.cache === 'force-cache') {
    revalidate = null;
  } else {
    return undefined;
  }
  if (options?.shared !== true && CREDENTIALS.some((name) => request.headers.has(name))) {
    return undefined;
  }
  const varying = VARYING_HEADERS.map((name) => `${name}:${request.headers.get(name) ?? ''}`);
  // Dimensions such as the locale shape responses without showing in the
  // URL or headers, so entries are kept apart by them as well.
  const dimensioned = Object.entries(dimensions)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `dimension ${JSON.stringify(name)}:${JSON.stringify(value)}`);
  return {
    key: [`${request.method} ${request.url}`, ...varying, ...dimensioned].join('\n'),
    revalidate,
    options: options ?? {},
  };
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

function encodeBody(bytes: Uint8Array): Pick<WireResponse, 'body' | 'encoding'> {
  try {
    return { body: strictText.decode(bytes), encoding: 'text' };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { body: toBase64(bytes), encoding: 'base64' };
  }
}

function toResponse(wire: WireResponse): Response {
  const body = wire.encoding === 'text' ? wire.body : fromBase64(wire.body);
  return new Response(body, { status: wire.status, headers: wire.headers });
}

/** Whether the server's answer may be kept for others. */
function keepable(response: Response): boolean {
  const control = response.headers.get('cache-control')?.toLowerCase() ?? '';
  return response.ok && !/\b(no-store|private)\b/.test(control);
}

function invoke(command: string, request: unknown): Promise<unknown> {
  return commands('fetch').invoke('spark', command, [request]);
}

/** Fetch for the cache under a lease, and hand the caller its own copy. */
async function fetchAndKeep(
  request: Request,
  policy: Policy,
  upstream: Upstream,
): Promise<Response> {
  const store = policy.options.store ?? null;
  let response: Response;
  try {
    response = await upstream(request);
  } catch (error) {
    await invoke('cacheRelease', { key: policy.key, store });
    throw error;
  }
  if (!keepable(response)) {
    await invoke('cacheRelease', { key: policy.key, store });
    return response;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const headers = [...response.headers].filter(([name]) => !TRANSFER_HEADERS.has(name));
  const wire: WireResponse = { status: response.status, headers, ...encodeBody(bytes) };
  await invoke('cachePut', { key: policy.key, store, response: wire });
  return new Response(bytes, { status: response.status, headers });
}

async function cachedFetch(
  request: Request,
  options: FetchCacheOptions | undefined,
  upstream: Upstream,
): Promise<Response> {
  const store = requestStorage.getStore();
  // A prerendered page goes stale with the data it shows, and a cached
  // function's result with the data it was computed from.
  const tagged = cacheScopeStorage.getStore()?.tags ?? store?.tags;
  for (const tag of options?.tags ?? []) tagged?.add(tag);
  const policy = policyFor(request, options, store?.dimensions);
  // Spark's own endpoints (the development server's modules) are machinery,
  // not data the page shows.
  const shell = new URL(request.url).pathname.startsWith('/__spark/')
    ? undefined
    : uncachedInShell();
  if (policy === undefined) {
    // Not cached, so per request: a hole in a static shell.
    if (shell === undefined) return upstream(request);
    shell.holes.add(`an uncached fetch of ${request.url}`);
    return hole();
  }
  // Cached, so the shell lasts as long as the response does.
  if (shell !== undefined && policy.revalidate !== null) {
    shell.revalidate = Math.min(shell.revalidate ?? Infinity, policy.revalidate);
  }

  let lookup: Lookup;
  try {
    // The server answers in the shape `Lookup` describes.
    lookup = (await invoke('cacheLookup', {
      key: policy.key,
      store: policy.options.store ?? null,
      revalidate: policy.revalidate,
      tags: policy.options.tags ?? [],
    })) as Lookup;
  } catch (error) {
    // A cache that cannot be reached must not take the page down with it.
    console.error('the data cache could not be read; fetching directly:', error);
    return upstream(request);
  }

  switch (lookup.kind) {
    case 'fresh':
      return toResponse(lookup.response);
    case 'stale':
      if (lookup.refresh) {
        // Served stale now; the next caller gets what this fetches.
        const refreshing = fetchAndKeep(request.clone(), policy, upstream);
        void refreshing.catch((error: unknown) => {
          console.error(`refreshing the cached ${request.url} failed:`, error);
        });
      }
      return toResponse(lookup.response);
    case 'miss':
      return lookup.lease ? fetchAndKeep(request, policy, upstream) : upstream(request);
  }
}

/** Put the data cache between `fetch` and the network. */
export function installDataCache(): void {
  Object.defineProperty(globalThis, Symbol.for('spark.dataCache'), {
    value: cachedFetch,
    configurable: true,
  });
}
