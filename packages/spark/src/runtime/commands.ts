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

/** The bridge to Rust commands that Spark's runtime installs. */
export type Commands = {
  invoke: (plugin: string, command: string, parameters: unknown[]) => Promise<unknown>;
  invokeSync: (plugin: string, command: string, parameters: unknown[]) => unknown;
};

export function commands(caller: string): Commands {
  // The runtime installs the bridge before any application code runs, and
  // only there: elsewhere the property is missing.
  const bridge = (globalThis as Record<symbol, Commands | undefined>)[Symbol.for('spark.commands')];
  if (bridge === undefined) {
    throw new Error(`${caller} can only be used on a Spark server`);
  }
  return bridge;
}
