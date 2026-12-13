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

// What the server knows about the request being handled. One store per
// request, carried through every await by AsyncLocalStorage.

import { AsyncLocalStorage } from 'node:async_hooks';

import type { PageLocation } from './payload.js';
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
};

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
  };
}

export function currentRequest(caller: string): RequestStore {
  const store = requestStorage.getStore();
  if (store === undefined) {
    throw new Error(`${caller} can only be used while the server handles a request`);
  }
  if (store.prerendering !== undefined) {
    throw new Error(
      `${caller} reads the request, but ${store.prerendering} is prerendered: it is rendered once, for every visitor. Remove \`export const prerender\` to render it per request.`,
    );
  }
  return store;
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
