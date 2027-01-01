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
async fn web_standard_globals_are_installed() {
    let mut runtime = SparkRuntime::new().expect("the runtime must start");
    runtime
        .run_script(
            "globals.js",
            r#"
            const expected = [
              'AbortController', 'AsyncLocalStorage', 'Blob', 'CompressionStream', 'DOMException', 'Event',
              'EventTarget', 'FormData', 'Headers', 'MessageChannel', 'ReadableStream',
              'Request', 'Response', 'TextDecoder', 'TextEncoder', 'TransformStream', 'URL',
              'URLPattern', 'URLSearchParams', 'WritableStream', 'atob', 'btoa', 'clearTimeout',
              'console', 'crypto', 'fetch', 'performance', 'queueMicrotask', 'setTimeout',
              'structuredClone',
            ];
            const missing = expected.filter((name) => typeof globalThis[name] === 'undefined');
            if (missing.length > 0) throw new Error(`missing globals: ${missing.join(', ')}`);

            const forbidden = ['Buffer', 'require', 'module', 'global', 'setImmediate'];
            const leaked = forbidden.filter((name) => name in globalThis);
            if (leaked.length > 0) throw new Error(`Node.js globals leaked: ${leaked.join(', ')}`);

            const processKeys = Object.keys(process).join();
            if (processKeys !== 'env') throw new Error(`process carries more than env: ${processKeys}`);
            "#,
        )
        .await
        .expect("the global scope must be complete");
}

#[tokio::test]
async fn streams_timers_and_crypto_work_together() {
    let mut runtime = SparkRuntime::new().expect("the runtime must start");
    runtime
        .run_script(
            "streams.js",
            r#"
            (async () => {
              const stream = new ReadableStream({
                async start(controller) {
                  await new Promise((resolve) => setTimeout(resolve, 5));
                  controller.enqueue(new TextEncoder().encode('hello '));
                  controller.enqueue(new TextEncoder().encode(crypto.randomUUID().length + ''));
                  controller.close();
                },
              });
              const text = await new Response(stream).text();
              if (text !== 'hello 36') throw new Error(`unexpected body: ${text}`);
              const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('spark'));
              if (digest.byteLength !== 32) throw new Error('digest has the wrong length');
              globalThis.done = true;
            })().catch((error) => { globalThis.failure = String(error); });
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
        .expect("the async work must have succeeded");
}

#[tokio::test]
async fn zero_delay_timers_run_as_soon_as_the_current_task_is_done() {
    let mut runtime = SparkRuntime::new().expect("the runtime must start");
    runtime
        .run_script(
            "timers.js",
            r#"
            const storage = new AsyncLocalStorage();
            const order = [];
            storage.run('request', () => {
              setTimeout(() => order.push('delayed'), 5);
              setTimeout((first, second) => {
                order.push(`zero:${storage.getStore()}:${first}${second}`);
                setTimeout(() => order.push('nested'));
              }, 0, 'a', 'b');
              const cancelled = setTimeout(() => order.push('cancelled'), 0);
              if (typeof cancelled !== 'number') throw new Error('timer ids are numbers');
              clearTimeout(cancelled);
              setTimeout(() => order.push('second'));
              Promise.resolve().then(() => order.push('microtask'));
              order.push('current');
            });
            (async () => {
              await new Promise((resolve) => setTimeout(resolve, 20));
              const started = performance.now();
              for (let round = 0; round < 200; round++) {
                await new Promise((resolve) => setTimeout(resolve, 0));
              }
              // A tick of the timer wheel would take a millisecond or more.
              const each = (performance.now() - started) / 200;
              globalThis.result = `${order.join(' ')} | ${each < 0.5 ? 'fast' : `${each} ms`}`;
            })();
            "#,
        )
        .await
        .expect("the script must run");
    runtime
        .run_script(
            "check.js",
            "const expected = 'current microtask zero:request:ab second nested delayed | fast'; if (globalThis.result !== expected) throw new Error(String(globalThis.result));",
        )
        .await
        .expect("zero-delay timers must run in order, in their context, without waiting for a tick");
}
