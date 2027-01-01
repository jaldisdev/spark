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

#![allow(clippy::expect_used, clippy::panic)]

use std::path::PathBuf;

use spark_runtime::{
    BridgeRequest, HandlerError, PendingResponse, RuntimeError, RuntimeSettings, SparkRuntime,
};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

async fn runtime_for(name: &str) -> SparkRuntime {
    let root = fixture(name);
    let mut runtime = SparkRuntime::with_bundle(&root, &RuntimeSettings::default())
        .expect("the runtime must start");
    runtime
        .load_handler(&root.join("index.js"))
        .await
        .expect("the handler must load");
    runtime
}

fn get(path: &str) -> BridgeRequest {
    BridgeRequest {
        method: "GET".to_owned(),
        url: format!("http://localhost{path}"),
        headers: vec![("user-agent".to_owned(), "spark-test".to_owned())],
        context: None,
    }
}

/// Drives the event loop while collecting the response, the way the isolate
/// thread and a connection task cooperate in the server.
async fn collect(
    runtime: &mut SparkRuntime,
    pending: PendingResponse,
) -> (
    Result<spark_runtime::ResponseHead, HandlerError>,
    Vec<Result<String, HandlerError>>,
) {
    let PendingResponse { head, mut body } = pending;
    let reading = async move {
        let head = head.await.expect("the head is always answered");
        let mut chunks = Vec::new();
        while let Some(chunk) = body.recv().await {
            chunks.push(chunk.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()));
        }
        (head, chunks)
    };
    let (looped, collected) = tokio::join!(runtime.run_event_loop(), reading);
    looped.expect("the event loop must not fail");
    collected
}

#[tokio::test]
async fn a_streamed_response_arrives_chunk_by_chunk() {
    let mut runtime = runtime_for("streaming").await;
    let pending = runtime
        .dispatch(get("/hello"), None)
        .expect("dispatch must work");
    let (head, chunks) = collect(&mut runtime, pending).await;

    let head = head.expect("the handler must succeed");
    assert_eq!(head.status, 201);
    assert!(
        head.headers
            .contains(&("x-agent".to_owned(), "spark-test".to_owned()))
    );
    let chunks: Vec<String> = chunks
        .into_iter()
        .map(|chunk| chunk.expect("no body error"))
        .collect();
    assert_eq!(chunks, ["<p>method GET /hello</p>", "<p>late /hello</p>"]);
}

#[tokio::test]
async fn concurrent_requests_keep_their_own_context() {
    let mut runtime = runtime_for("streaming").await;
    let first = runtime
        .dispatch(get("/first"), None)
        .expect("dispatch must work");
    let second = runtime
        .dispatch(get("/second"), None)
        .expect("dispatch must work");

    let read = |pending: PendingResponse| async move {
        let PendingResponse { head, mut body } = pending;
        head.await.expect("answered").expect("succeeded");
        let mut text = String::new();
        while let Some(chunk) = body.recv().await {
            text.push_str(&String::from_utf8_lossy(&chunk.expect("no body error")));
        }
        text
    };
    let (looped, first, second) = tokio::join!(runtime.run_event_loop(), read(first), read(second));
    looped.expect("the event loop must not fail");

    assert_eq!(first, "<p>method GET /first</p><p>late /first</p>");
    assert_eq!(second, "<p>method GET /second</p><p>late /second</p>");
}

#[tokio::test]
async fn a_throwing_handler_is_reported_instead_of_a_head() {
    let mut runtime = runtime_for("failing").await;
    let pending = runtime
        .dispatch(get("/"), None)
        .expect("dispatch must work");
    let (head, chunks) = collect(&mut runtime, pending).await;

    let error = head.expect_err("the handler threw");
    assert!(error.message.contains("the handler broke"), "{error}");
    assert!(chunks.is_empty());
}

#[tokio::test]
async fn a_handler_must_return_a_response() {
    let mut runtime = runtime_for("failing").await;
    let pending = runtime
        .dispatch(get("/not-a-response"), None)
        .expect("dispatch must work");
    let (head, _) = collect(&mut runtime, pending).await;

    let error = head.expect_err("a string is not a Response");
    assert!(error.message.contains("must return a Response"), "{error}");
}

#[tokio::test]
async fn a_body_that_fails_midway_ends_with_an_error() {
    let mut runtime = runtime_for("failing").await;
    let pending = runtime
        .dispatch(get("/mid-stream"), None)
        .expect("dispatch must work");
    let (head, chunks) = collect(&mut runtime, pending).await;

    assert_eq!(head.expect("the head was sent").status, 200);
    assert_eq!(chunks.first(), Some(&Ok("partial".to_owned())));
    let last = chunks.last().expect("there is a final entry");
    assert!(
        matches!(last, Err(error) if error.message.contains("the body broke")),
        "{last:?}"
    );
}

#[tokio::test]
async fn node_modules_other_than_async_hooks_are_refused() {
    let root = fixture("node-import");
    let mut runtime = SparkRuntime::with_bundle(&root, &RuntimeSettings::default())
        .expect("the runtime must start");
    let error = runtime
        .load_handler(&root.join("index.js"))
        .await
        .expect_err("node:fs must not load");
    let message = error.to_string();
    assert!(message.contains("web-standard APIs only"), "{message}");
    assert!(
        message.contains("imported by file://") && message.contains("node-import/index.js"),
        "{message}"
    );
}

#[tokio::test]
async fn node_modules_named_without_their_scheme_are_refused_the_same_way() {
    let root = fixture("bare-node-import");
    let mut runtime = SparkRuntime::with_bundle(&root, &RuntimeSettings::default())
        .expect("the runtime must start");
    let error = runtime
        .load_handler(&root.join("index.js"))
        .await
        .expect_err("url must not load");
    let message = error.to_string();
    assert!(message.contains("'node:url' is not available"), "{message}");
    assert!(message.contains("bare-node-import/index.js"), "{message}");
}

#[tokio::test]
async fn modules_outside_the_bundle_are_refused() {
    let root = fixture("streaming");
    let mut runtime = SparkRuntime::with_bundle(&root, &RuntimeSettings::default())
        .expect("the runtime must start");
    let error = runtime
        .load_handler(&fixture("failing").join("index.js"))
        .await
        .expect_err("a sibling directory is outside the bundle");
    assert!(matches!(error, RuntimeError::Core(_)), "{error}");
    assert!(
        error.to_string().contains("outside the server bundle"),
        "{error}"
    );
}

#[tokio::test]
async fn a_request_body_is_streamed_into_the_handler() {
    let mut runtime = runtime_for("echo").await;
    let (sender, receiver) = tokio::sync::mpsc::channel(1);
    let request = BridgeRequest {
        method: "POST".to_owned(),
        ..get("/echo")
    };
    let pending = runtime
        .dispatch(request, Some(receiver))
        .expect("dispatch must work");

    let feeding = async move {
        for part in ["one ", "", "two ", "three"] {
            sender
                .send(Ok(bytes::Bytes::from(part)))
                .await
                .expect("the handler must keep reading");
        }
    };
    let (_, (head, chunks)) = tokio::join!(feeding, collect(&mut runtime, pending));

    assert_eq!(head.expect("the handler must succeed").status, 200);
    let body: String = chunks
        .into_iter()
        .map(|chunk| chunk.expect("no body error"))
        .collect();
    assert_eq!(body, "POST ONE TWO THREE");
}

/// Answers every request with the number of requests it has seen so far.
async fn counting_server() -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("binds");
    let address = listener.local_addr().expect("an address");
    let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = std::sync::Arc::clone(&count);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let seen = counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            tokio::spawn(async move {
                let mut buffer = [0_u8; 4096];
                let read = stream
                    .read(&mut buffer)
                    .await
                    .expect("the request can be read");
                assert!(read > 0, "the client sent a request");
                let body = seen.to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream
                    .write_all(response.as_bytes())
                    .await
                    .expect("the response can be written");
            });
        }
    });
    (format!("http://{address}/data"), count)
}

#[tokio::test]
async fn identical_fetches_during_one_request_share_one_call() {
    let (upstream, count) = counting_server().await;
    let mut runtime = runtime_for("memo").await;
    let request = BridgeRequest {
        url: format!("http://localhost/?upstream={upstream}"),
        ..get("/")
    };
    let pending = runtime.dispatch(request, None).expect("dispatch must work");
    let (head, chunks) = collect(&mut runtime, pending).await;
    assert_eq!(head.expect("the handler must succeed").status, 200);
    let body: String = chunks
        .into_iter()
        .map(|chunk| chunk.expect("no body error"))
        .collect();
    let answer: serde_json::Value = serde_json::from_str(&body).expect("JSON");

    assert_eq!(answer["first"], "1");
    assert_eq!(
        answer["second"], "1",
        "a concurrent identical fetch shares the call"
    );
    assert_eq!(
        answer["third"], "1",
        "a later identical fetch reuses it too"
    );
    assert_eq!(answer["fresh"], "2", "no-store goes upstream");
    assert_eq!(
        answer["otherHeaders"], "3",
        "different headers are a different request"
    );
    assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 3);

    // The next request starts without memory of the previous one.
    let request = BridgeRequest {
        url: format!("http://localhost/?upstream={upstream}"),
        ..get("/")
    };
    let pending = runtime.dispatch(request, None).expect("dispatch must work");
    let (_, chunks) = collect(&mut runtime, pending).await;
    let body: String = chunks
        .into_iter()
        .map(|chunk| chunk.expect("no body error"))
        .collect();
    let answer: serde_json::Value = serde_json::from_str(&body).expect("JSON");
    assert_eq!(answer["first"], "4");
}
