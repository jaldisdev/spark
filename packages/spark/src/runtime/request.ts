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

// What the server knows about the request being handled. One store per
// request, carried through every await by AsyncLocalStorage.

import { AsyncLocalStorage } from 'node:async_hooks';

import type { CacheLifetime } from '../config.js';
import type { Commands } from './commands.js';
import type { PageLocation } from './payload.js';
import type { CachedEntry } from './plan.js';
import type { ServerErrorReport } from './report.js';

/**
 * What may happen at this point of the request: only middleware, actions and
 * route handlers may set cookies.
 */
export type RequestPhase = 'middleware' | 'render' | 'action' | 'handler';

export type RequestStore = {
  request: Request;
  phase: RequestPhase;
  /** `Set-Cookie` values to send with the response, by cookie name. */
  setCookies: Map<string, string>;
  /** Cookie values as the rest of the request should see them. */
  cookieValues: Map<string, string | undefined>;
  locals: Record<string, unknown>;
  /** The request dimensions Rust middleware set, by name. */
  dimensions: Readonly<Record<string, string>>;
  /** The request attributes Rust middleware set, by name. */
  attributes: Readonly<Record<string, unknown>>;
  /** Where the request's page is, for the navigation hooks. */
  location?: PageLocation;
  /** Unexpected server errors of this request, for the development overlay. */
  errors: ServerErrorReport[];
  /**
   * Set while rendering a page that is prerendered: it is rendered once for
   * every visitor, so what one request carries is not its to read.
   */
  prerendering: string | undefined;
  /** The tags of the data the request fetched, which invalidate what it rendered. */
  tags: Set<string>;
  /** How long a prerendered page stays fresh, in seconds, as the page says. */
  revalidate: number | undefined;
  /** How long browsers may keep what was rendered, from the cached functions it used. */
  stale: number | undefined;
  /** Results of `'use cache: private'` functions, by key, for this request only. */
  privateResults: Map<string, Promise<unknown>>;
  /**
   * Set while rendering a page's static shell: what reads the request waits
   * forever, so it becomes a hole the request fills in.
   */
  shell: boolean;
  /**
   * Cached results a shell was rendered with, by key without dimensions:
   * filled while the build renders it, read first when a request resumes it,
   * so what the request renders agrees with the shell.
   */
  cacheSnapshot: Map<string, CachedEntry>;
  /** Shared cached functions being looked up or computed, by id, with how many calls. */
  pendingCache: Map<string, number>;
  /** What a shell's render did that a shell cannot hold, to fail its build with. */
  shellProblems: string[];
  /** What made the holes of a shell, in the order they were made, for messages. */
  holes: Set<string>;
  /** Set while a shell's metadata resolves: its head is static, so the request is refused. */
  shellMetadata: boolean;
  /**
   * Set while rendering the shell every URL of a route shares: its
   * parameters are holes too.
   */
  genericShell: boolean;
  /**
   * Set while rendering for or from the shell every URL of a route shares:
   * segments are keyed without their parameter values, as in that shell.
   */
  routeShell: boolean;
  /** In development, the check of the page's static shell, running beside its render. */
  shellCheck: Promise<void> | undefined;
};

/** A `'use cache'` function running: what it settles on as it runs. */
export type CacheScope = {
  kind: 'shared' | 'private';
  /** The directive, for messages. */
  directive: string;
  /** The shortest of each field the function's own `cacheLife` calls gave. */
  explicit: CacheLifetime | undefined;
  /** The shortest of each field of the cached functions it called. */
  inner: CacheLifetime | undefined;
  tags: Set<string>;
};

// Kept on the global object for the reason the request store is.
const SCOPE_KEY = Symbol.for('spark.cacheScopeStorage');
const scopes = globalThis as unknown as Record<symbol, AsyncLocalStorage<CacheScope> | undefined>;
export const cacheScopeStorage: AsyncLocalStorage<CacheScope> = (scopes[SCOPE_KEY] ??=
  new AsyncLocalStorage<CacheScope>());

// One per process, kept on the global object: in development a change makes
// the next request evaluate the modules afresh, and a request still running
// may then load a new copy of this module, which must find the same store.
const STORAGE_KEY = Symbol.for('spark.requestStorage');
// The global object has no declared slot for it; this key is Spark's own.
const shared = globalThis as unknown as Record<symbol, AsyncLocalStorage<RequestStore> | undefined>;
export const requestStorage: AsyncLocalStorage<RequestStore> = (shared[STORAGE_KEY] ??=
  new AsyncLocalStorage<RequestStore>());

export function createRequestStore(
  request: Request,
  dimensions: Readonly<Record<string, string>> = {},
  attributes: Readonly<Record<string, unknown>> = {},
): RequestStore {
  return {
    request,
    phase: 'render',
    setCookies: new Map(),
    cookieValues: new Map(),
    locals: {},
    dimensions,
    attributes,
    errors: [],
    prerendering: undefined,
    tags: new Set(),
    revalidate: undefined,
    stale: undefined,
    privateResults: new Map(),
    shell: false,
    cacheSnapshot: new Map(),
    pendingCache: new Map(),
    shellProblems: [],
    holes: new Set(),
    shellMetadata: false,
    shellCheck: undefined,
    genericShell: false,
    routeShell: false,
  };
}

/**
 * The request being handled, for `caller` to read. `dimensions()` may be read
 * inside `'use cache'`, as they are part of what a cached result is kept by.
 */
export function currentRequest(
  caller: string,
  options: { cacheable?: boolean } = {},
): RequestStore {
  const store = requestStorage.getStore();
  if (store === undefined) {
    throw new Error(`${caller} can only be used while the server handles a request`);
  }
  const scope = cacheScopeStorage.getStore();
  if (scope?.kind === 'shared' && options.cacheable !== true) {
    throw new Error(
      `${caller} reads the request, but it is called inside a '${scope.directive}' function, whose result is shared by every request. Read it outside and pass what you need as an argument, or use 'use cache: private'.`,
    );
  }
  if (store.prerendering !== undefined) {
    throw new Error(
      `${caller} reads the request, but ${store.prerendering} is prerendered: it is rendered once, for every visitor. Remove \`export const prerender\` to render it per request.`,
    );
  }
  return store;
}

/** What request data gives while the static shell renders: nothing, ever. */
export function hole<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

/**
 * What `caller` gives while a static shell renders: a hole, except in the
 * page's metadata, whose head is rendered once for every request.
 */
export function shellHole<T>(store: RequestStore, caller: string): Promise<T> {
  if (store.shellMetadata) {
    throw new Error(
      `${caller} is read by the metadata of ${new URL(store.request.url).pathname}, which is kept as a static shell: its head is rendered once, for every request, and cannot read the request`,
    );
  }
  store.holes.add(caller);
  return hole();
}

/**
 * The request whose static shell is rendering here, outside any cached
 * function: what it reads that is not cached would be kept for everyone.
 */
export function uncachedInShell(): RequestStore | undefined {
  if (exemption.count > 0) return undefined;
  const store = requestStorage.getStore();
  if (store?.shell !== true) return undefined;
  const scope = cacheScopeStorage.getStore();
  // A private result is the visitor's own: it is no cached function here.
  return scope === undefined || scope.kind === 'private' ? store : undefined;
}

/**
 * Refuse a value that differs from request to request (the time, a random
 * number) while a static shell renders outside `'use cache'`: kept in the
 * shell, it would be the same for everyone.
 */
function refuseInShell(what: string): void {
  const store = uncachedInShell();
  if (store === undefined) return;
  const problem = `${what} was used while rendering the static shell of ${new URL(store.request.url).pathname}, where it would be the same for every request. Call it after \`await connection()\`, inside <Suspense>, to have it per request, or in a 'use cache' function to keep its value with the cached result.`;
  store.shellProblems.push(problem);
  throw new Error(problem);
}

const COMMANDS_KEY = Symbol.for('spark.commands');

/**
 * Leave the application's commands (its native code, the key-value store)
 * out of static shells: what they answer is per request unless a cached
 * function keeps it. Spark's own commands are its machinery and pass.
 */
function guardCommands(): void {
  const slots = globalThis as unknown as Record<symbol, Commands | undefined>;
  const bridge = slots[COMMANDS_KEY];
  if (bridge === undefined) return;
  const application = (plugin: string): boolean => plugin !== 'spark';
  Object.defineProperty(globalThis, COMMANDS_KEY, {
    configurable: true,
    value: Object.freeze({
      invoke: (plugin: string, command: string, parameters: unknown[]): Promise<unknown> => {
        const store = application(plugin) ? uncachedInShell() : undefined;
        if (store === undefined) return bridge.invoke(plugin, command, parameters);
        store.holes.add(`the command ${plugin}.${command}()`);
        return hole();
      },
      invokeSync: (plugin: string, command: string, parameters: unknown[]): unknown => {
        // It cannot wait for the request: it is refused instead.
        if (application(plugin)) refuseInShell(`The command ${plugin}.${command}()`);
        return bridge.invokeSync(plugin, command, parameters);
      },
    } satisfies Commands),
  });
}

const GUARDS_KEY = Symbol.for('spark.shellGuards');

// Set while the framework itself starts a render: React's and its bundler's
// own set-up may use the time or randomness, which the shell does not keep.
// On the global object: the HTML renderer has its own copy of this module.
const EXEMPT_KEY = Symbol.for('spark.shellGuardsExempt');
const exemption = ((globalThis as unknown as Record<symbol, { count: number } | undefined>)[
  EXEMPT_KEY
] ??= { count: 0 });

/** Run `start`, the synchronous start of a framework render, unguarded. */
export function unguarded<T>(start: () => T): T {
  exemption.count += 1;
  try {
    return start();
  } finally {
    exemption.count -= 1;
  }
}

/** Guard the clock and randomness against use while static shells render. */
export function installShellGuards(): void {
  const installed = globalThis as unknown as Record<symbol, boolean | undefined>;
  if (installed[GUARDS_KEY] === true) return;
  installed[GUARDS_KEY] = true;
  guardCommands();
  const now = Date.now.bind(Date);
  Date.now = () => {
    refuseInShell('Date.now()');
    return now();
  };
  globalThis.Date = new Proxy(Date, {
    construct(target, parameters, newTarget) {
      if (parameters.length === 0) refuseInShell('new Date()');
      // `Reflect.construct` gives an object of the constructor it is asked
      // for; `Date` makes dates.
      return Reflect.construct(target, parameters, newTarget) as object;
    },
    apply(target, self, parameters) {
      refuseInShell('Date()');
      return Reflect.apply(target, self, parameters) as unknown;
    },
  });
  const random = Math.random.bind(Math);
  Math.random = () => {
    refuseInShell('Math.random()');
    return random();
  };
  const randomUUID = crypto.randomUUID.bind(crypto);
  crypto.randomUUID = () => {
    refuseInShell('crypto.randomUUID()');
    return randomUUID();
  };
}

/** The response with the cookies the request set. */
export function withCookies(response: Response, store: RequestStore): Response {
  if (store.setCookies.size === 0) return response;
  const headers = new Headers(response.headers);
  for (const value of store.setCookies.values()) headers.append('set-cookie', value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
