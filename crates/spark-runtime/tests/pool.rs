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

#![allow(clippy::expect_used)]

use std::path::PathBuf;
use std::sync::Arc;

use spark_runtime::{BridgeRequest, PendingResponse, PoolConfig, PoolError, RuntimePool};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn config(name: &str, size: usize) -> PoolConfig {
    PoolConfig {
        size,
        bundle_root: fixture(name),
        entry: fixture(name).join("index.js"),
    }
}

async fn body_of(pending: PendingResponse) -> String {
    let PendingResponse { head, mut body } = pending;
    head.await.expect("answered").expect("succeeded");
    let mut text = String::new();
    while let Some(chunk) = body.recv().await {
        text.push_str(&String::from_utf8_lossy(&chunk.expect("no body error")));
    }
    text
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn requests_are_spread_over_the_isolates_and_all_complete() {
    let pool = Arc::new(RuntimePool::start(&config("streaming", 2)).expect("the pool must start"));
    assert_eq!(pool.size(), 2);

    let mut tasks = Vec::new();
    for index in 0..8 {
        let pool = Arc::clone(&pool);
        tasks.push(tokio::spawn(async move {
            let pending = pool
                .dispatch(
                    BridgeRequest {
                        method: "GET".to_owned(),
                        url: format!("http://localhost/{index}"),
                        headers: Vec::new(),
                    },
                    None,
                )
                .await
                .expect("dispatch must work");
            (index, body_of(pending).await)
        }));
    }
    for task in tasks {
        let (index, body) = task.await.expect("the task must not panic");
        assert_eq!(
            body,
            format!("<p>method GET /{index}</p><p>late /{index}</p>")
        );
    }
}

#[test]
fn a_bundle_that_fails_to_load_fails_startup() {
    let error = RuntimePool::start(&config("node-import", 1))
        .err()
        .expect("startup must fail");
    assert!(
        matches!(error, PoolError::Startup { index: 0, .. }),
        "{error}"
    );
    assert!(
        error.to_string().contains("web-standard APIs only"),
        "{error}"
    );
}

#[test]
fn an_empty_pool_is_refused() {
    assert!(matches!(
        RuntimePool::start(&config("streaming", 0)),
        Err(PoolError::Empty)
    ));
}
