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

declare module 'virtual:spark/middleware' {
  /** The global middleware stack, outermost first. */
  export const entries: {
    /** How the stack names the module, for messages. */
    name: string;
    module: Record<string, unknown>;
    /** The matcher the configuration gave, already checked and normalised. */
    matcher: { source: string; has: unknown[]; missing: unknown[] }[] | undefined;
    /** Whether it runs for prerendered pages, when the configuration says. */
    prerendered: boolean | undefined;
  }[];
}

declare module 'virtual:spark/routes' {
  /** Convention files of the route tree, relative to `src/app`. */
  export const files: string[];
  /** The configured hosts: each tree's name and the host names it answers. */
  export const hosts: Record<string, string[]>;
  /** A loader for each of those files. */
  export const modules: Record<string, () => Promise<Record<string, unknown>>>;
}
