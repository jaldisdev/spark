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

// Request-scoped values for server code.

import { currentRequest, shellHole } from './runtime/request.js';

/**
 * Wait for the request, for what must differ from request to request (the
 * time, a random id). In a static shell it never comes: what follows is a
 * hole, rendered per request inside its `<Suspense>` boundary.
 */
export function connection(): Promise<void> {
  const store = currentRequest('connection()');
  if (store.shell) return shellHole(store, 'connection()');
  return Promise.resolve();
}

/**
 * The shape of `locals()`. Applications describe theirs by declaration
 * merging:
 *
 * ```ts
 * declare module '@jaldis/spark/server' {
 *   interface Locals { session?: Session }
 * }
 * ```
 */
export interface Locals {
  [name: string]: unknown;
}

/**
 * Values that live for one request, such as the session middleware loaded:
 * set once, read from any server component, action or route handler.
 */
export function locals(): Promise<Locals> {
  const store = currentRequest('locals()');
  if (store.shell) return shellHole(store, 'locals()');
  return Promise.resolve(store.locals);
}

/**
 * The shape of `dimensions()`. Applications name theirs by declaration
 * merging:
 *
 * ```ts
 * declare module '@jaldis/spark/server' {
 *   interface Dimensions { language?: string; region?: string }
 * }
 * ```
 */
export interface Dimensions {
  [name: string]: string | undefined;
}

/**
 * The request dimensions Rust middleware set for this request, such as the
 * locale. Cached `fetch` responses are kept apart by them, and the browser
 * drops the pages it kept when they change.
 */
export function dimensions(): Promise<Readonly<Dimensions>> {
  const store = currentRequest('dimensions()', { cacheable: true });
  if (store.shell) return shellHole(store, 'dimensions()');
  return Promise.resolve(store.dimensions);
}

/**
 * The shape of `attributes()`. Applications describe theirs by declaration
 * merging:
 *
 * ```ts
 * declare module '@jaldis/spark/server' {
 *   interface Attributes { session?: SessionSnapshot }
 * }
 * ```
 */
export interface Attributes {
  [name: string]: unknown;
}

/**
 * The request attributes Rust middleware set for this request, such as the
 * visitor's session. Unlike dimensions, they do not keep cached data apart and
 * never reach the browser; a client cannot forge them.
 */
export function attributes(): Promise<Readonly<Attributes>> {
  const store = currentRequest('attributes()');
  if (store.shell) return shellHole(store, 'attributes()');
  return Promise.resolve(store.attributes);
}
