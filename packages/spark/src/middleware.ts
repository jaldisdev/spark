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

import type { Matcher } from './config.js';
import type { RouteParams, RoutePattern } from './routes.js';

export type { Matcher, MatcherEntry } from './config.js';

/**
 * Continue with the rest of the stack and the application. Global middleware
 * may pass a request for another path on this server to rewrite; middleware
 * in a route directory may change headers but not the URL.
 */
export type Next = (request?: Request) => Promise<Response>;

/**
 * Middleware wraps everything after it: it may answer on its own, or call
 * `next` and change the response on its way out.
 *
 * It runs for requests the application answers (pages, route handlers and
 * server actions). Static files are sent before it; Rust middleware wraps
 * all requests.
 */
export type Middleware = (request: Request, next: Next) => Response | Promise<Response>;

/** Middleware in a route directory, which also sees the route's parameters. */
export type RouteMiddleware<Pattern extends RoutePattern = RoutePattern> = (
  request: Request,
  next: Next,
  context: { params: Promise<RouteParams<Pattern>> },
) => Response | Promise<Response>;

/** What a global middleware module may export as `config`. */
export type MiddlewareConfig = {
  /** Without one, the middleware runs for every request the application answers. */
  matcher?: Matcher;
  /**
   * Whether the middleware runs for prerendered pages too. With `false`,
   * prerendered pages are served, and rendered at build time, without it:
   * catch-all middleware can leave them alone. Defaults to `true`, which
   * renders the pages it matches per request instead.
   */
  prerendered?: boolean;
};
