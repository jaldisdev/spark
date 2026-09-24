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

// Request-scoped values for server code.

import { currentRequest } from './runtime/request.js';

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
export function locals(): Locals {
  return currentRequest('locals()').locals;
}
