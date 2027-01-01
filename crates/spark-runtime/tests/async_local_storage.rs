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

#![allow(clippy::expect_used)]

use spark_runtime::SparkRuntime;

#[tokio::test]
async fn stores_follow_their_own_task_across_awaits_and_timers() {
    let mut runtime = SparkRuntime::new().expect("the runtime must start");
    runtime
        .run_script(
            "concurrent.js",
            r#"
            const storage = new AsyncLocalStorage();
            const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
            const seen = [];

            async function request(id, delays) {
              for (const delay of delays) {
                await sleep(delay);
                seen.push(`${id}:${storage.getStore()?.id}`);
                await Promise.resolve();
                queueMicrotask(() => seen.push(`${id}:micro:${storage.getStore()?.id}`));
              }
              return storage.getStore().id;
            }

            Promise.all([
              storage.run({ id: 'a' }, () => request('a', [10, 1, 7])),
              storage.run({ id: 'b' }, () => request('b', [1, 9, 2])),
            ]).then((results) => {
              if (results.join() !== 'a,b') throw new Error(`results: ${results}`);
              const crossed = seen.filter((entry) => {
                const [owner, ...rest] = entry.split(':');
                return rest.at(-1) !== owner;
              });
              if (crossed.length > 0) throw new Error(`stores leaked: ${crossed.join(' ')}`);
              if (storage.getStore() !== undefined) throw new Error('store visible outside run');
              globalThis.done = true;
            }).catch((error) => { globalThis.failure = String(error); });
            "#,
        )
        .await
        .expect("the script must run");
    runtime
        .run_script(
            "check.js",
            "if (globalThis.failure) throw new Error(globalThis.failure); if (!globalThis.done) throw new Error('never finished');",
        )
        .await
        .expect("each request must only ever see its own store");
}

#[tokio::test]
async fn nested_runs_restore_the_outer_store() {
    let mut runtime = SparkRuntime::new().expect("the runtime must start");
    runtime
        .run_script(
            "nested.js",
            r#"
            const first = new AsyncLocalStorage();
            const second = new AsyncLocalStorage();
            first.run(1, () => {
              second.run(2, () => {
                if (first.getStore() !== 1 || second.getStore() !== 2) throw new Error('inner');
                first.run(3, () => {
                  if (first.getStore() !== 3 || second.getStore() !== 2) throw new Error('innermost');
                });
                if (first.getStore() !== 1) throw new Error('outer store not restored');
              });
              if (second.getStore() !== undefined) throw new Error('second store leaked');
              const bound = AsyncLocalStorage.bind(() => first.getStore());
              first.run(4, () => {
                if (bound() !== 1) throw new Error('bind did not capture its context');
              });
            });
            "#,
        )
        .await
        .expect("nesting must restore each store");
}
