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

use std::path::PathBuf;
use std::sync::Arc;

use spark_runtime::{BridgeRequest, PendingResponse, PoolConfig, PoolError, RuntimePool};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn config(name: &str, size: usize) -> PoolConfig {
    PoolConfig::new(size, fixture(name), fixture(name).join("index.js"))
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
                        context: None,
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

fn get(path: &str) -> BridgeRequest {
    BridgeRequest {
        method: "GET".to_owned(),
        url: format!("http://localhost{path}"),
        headers: Vec::new(),
        context: None,
    }
}

async fn status_and_body(pool: &RuntimePool, path: &str) -> Result<(u16, String), String> {
    let PendingResponse { head, mut body } = pool
        .dispatch(get(path), None)
        .await
        .map_err(|error| error.to_string())?;
    let head = head
        .await
        .map_err(|_| "the isolate went away".to_owned())?
        .map_err(|error| error.message)?;
    let mut text = String::new();
    while let Some(chunk) = body.recv().await {
        text.push_str(&String::from_utf8_lossy(
            &chunk.map_err(|error| error.message)?,
        ));
    }
    Ok((head.status, text))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stuck_isolate_is_terminated_and_replaced() {
    let mut config = config("hostile", 1);
    config.max_blocking = std::time::Duration::from_millis(300);
    let pool = RuntimePool::start(&config).expect("the pool must start");

    let stuck = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        status_and_body(&pool, "/spin"),
    )
    .await
    .expect("the watchdog must end the request");
    assert!(
        stuck.is_err(),
        "a terminated request cannot succeed: {stuck:?}"
    );

    let after = status_and_body(&pool, "/")
        .await
        .expect("the replacement isolate must answer");
    assert_eq!(after, (200, "ok".to_owned()));
    assert_eq!(pool.replacements(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_isolate_that_runs_out_of_heap_is_replaced() {
    let mut config = config("hostile", 1);
    config.settings.max_heap_bytes = Some(64 * 1024 * 1024);
    let pool = RuntimePool::start(&config).expect("the pool must start");

    let grown = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        status_and_body(&pool, "/grow"),
    )
    .await
    .expect("running out of heap must end the request");
    assert!(
        grown.is_err(),
        "an exhausted request cannot succeed: {grown:?}"
    );

    let after = status_and_body(&pool, "/")
        .await
        .expect("the replacement isolate must answer");
    assert_eq!(after, (200, "ok".to_owned()));
    assert_eq!(pool.replacements(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unhandled_rejection_does_not_break_the_isolate() {
    let pool = RuntimePool::start(&config("hostile", 1)).expect("the pool must start");
    let answer = status_and_body(&pool, "/reject")
        .await
        .expect("the request must succeed");
    assert_eq!(answer, (200, "still answering".to_owned()));
    assert_eq!(
        status_and_body(&pool, "/").await,
        Ok((200, "ok".to_owned()))
    );
    assert_eq!(pool.replacements(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_allowed_variables_reach_process_env() {
    let mut config = config("hostile", 1);
    config.settings.environment =
        vec![("PUBLIC_URL".to_owned(), "https://example.test".to_owned())];
    let pool = RuntimePool::start(&config).expect("the pool must start");
    let (status, body) = status_and_body(&pool, "/environment")
        .await
        .expect("the request must succeed");
    assert_eq!(status, 200);
    assert_eq!(body, r#"{"PUBLIC_URL":"https://example.test"}"#);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn requests_avoid_an_isolate_that_is_busy() {
    let mut config = config("hostile", 2);
    config.max_blocking = std::time::Duration::from_secs(5);
    let pool = std::sync::Arc::new(RuntimePool::start(&config).expect("the pool must start"));

    let spinning = tokio::spawn({
        let pool = std::sync::Arc::clone(&pool);
        async move { status_and_body(&pool, "/spin").await }
    });
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

    for _ in 0..6 {
        let answer = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            status_and_body(&pool, "/"),
        )
        .await
        .expect("no quick request may queue behind the spinning isolate");
        assert_eq!(answer, Ok((200, "ok".to_owned())));
    }
    let spun = spinning.await.expect("the task must not panic");
    assert!(
        spun.is_err(),
        "the spinning request ends when the watchdog steps in"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_saturated_isolate_takes_on_only_a_few_requests_at_a_time() {
    let pool = Arc::new(RuntimePool::start(&config("admission", 1)).expect("the pool must start"));
    let send = |path: String| {
        let pool = Arc::clone(&pool);
        tokio::spawn(async move { status_and_body(&pool, &path).await })
    };
    let mut tasks: Vec<_> = (0..8).map(|_| send("/work".to_owned())).collect();
    // Long enough for the watchdog to see the isolate busy.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    tasks.extend((0..16).map(|_| send("/work?late".to_owned())));
    for task in tasks {
        let (status, _) = task.await.expect("no panic").expect("answered");
        assert_eq!(status, 200);
    }
    let (_, highest) = status_and_body(&pool, "/highest-late")
        .await
        .expect("answered");
    let highest: usize = highest.parse().expect("a number");
    assert!(
        highest <= 6,
        "requests admitted to a saturated isolate began beside {highest} others"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn requests_that_only_wait_are_not_held_back() {
    let pool = Arc::new(RuntimePool::start(&config("admission", 1)).expect("the pool must start"));
    let started = std::time::Instant::now();
    let tasks: Vec<_> = (0..40)
        .map(|_| {
            let pool = Arc::clone(&pool);
            tokio::spawn(async move { status_and_body(&pool, "/wait").await })
        })
        .collect();
    for task in tasks {
        task.await.expect("no panic").expect("answered");
    }
    assert!(
        started.elapsed() < std::time::Duration::from_millis(1000),
        "forty 200 ms waits took {:?}: they were queued",
        started.elapsed()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn requests_one_at_a_time_stay_on_the_isolate_that_is_warm() {
    let pool = RuntimePool::start(&config("identity", 4)).expect("the pool must start");
    let mut answered_by = std::collections::BTreeSet::new();
    for _ in 0..6 {
        let pending = pool.dispatch(get("/"), None).await.expect("dispatched");
        answered_by.insert(body_of(pending).await);
    }
    assert_eq!(
        answered_by.len(),
        1,
        "sequential requests visited several cold isolates"
    );
}
