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
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use serde_json::{Value, json};
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};
use spark::{Spark, SparkServer};
use spark_example_native::{Greeting, native};

fn client() -> reqwest::Client {
    if rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .is_err()
    {
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("a client")
}

async fn start() -> (SparkServer, String) {
    start_with(spark::config::AppConfig::default()).await
}

async fn start_with(config: spark::config::AppConfig) -> (SparkServer, String) {
    start_built(config, |builder| builder).await
}

async fn start_built(
    config: spark::config::AppConfig,
    configure: impl FnOnce(spark::SparkBuilder) -> spark::SparkBuilder,
) -> (SparkServer, String) {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixture");
    let server = configure(Spark::builder())
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(&fixture, fixture.join("index.js"))
        .config(config)
        .native(native())
        .state(Greeting("hello"))
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    (server, base)
}

#[tokio::test]
async fn native_routes_answer_with_typed_parameters() {
    let (server, base) = start().await;

    let echo: Value = client()
        .get(format!("{base}/api/echo/ada%20l"))
        .send()
        .await
        .expect("works")
        .text()
        .await
        .map(|text| serde_json::from_str::<Value>(&text).expect("JSON"))
        .expect("a body");
    assert_eq!(
        echo,
        json!({ "name": "ada l", "method": "GET", "body": "", "served_by": "global middleware" })
    );

    // The global middleware sets a request dimension the route reads.
    let localized: Value = client()
        .get(format!("{base}/api/echo/ada"))
        .header("x-language", "de")
        .send()
        .await
        .expect("works")
        .text()
        .await
        .map(|text| serde_json::from_str::<Value>(&text).expect("JSON"))
        .expect("a body");
    assert_eq!(localized["language"], "de");
    assert_eq!(localized["served_by"], "global middleware");

    let posted: Value = client()
        .post(format!("{base}/api/echo/grace"))
        .body("a body")
        .send()
        .await
        .expect("works")
        .text()
        .await
        .map(|text| serde_json::from_str::<Value>(&text).expect("JSON"))
        .expect("a body");
    assert_eq!(posted["body"], "a body");

    let sum = client()
        .get(format!("{base}/api/sum/40/2"))
        .send()
        .await
        .expect("works");
    assert_eq!(sum.headers()["content-type"], "text/plain; charset=utf-8");
    assert_eq!(sum.text().await.expect("a body"), "42");

    // `int` only matches digits, so this is no route at all and the
    // application answers.
    let unmatched: Value = client()
        .get(format!("{base}/api/sum/forty/2"))
        .send()
        .await
        .expect("works")
        .text()
        .await
        .map(|text| serde_json::from_str::<Value>(&text).expect("JSON"))
        .expect("a body");
    assert_eq!(unmatched["answeredBy"], "javascript");

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn methods_follow_http_rules() {
    let (server, base) = start().await;
    let url = format!("{base}/api/echo/x");

    let head = client().head(&url).send().await.expect("works");
    assert_eq!(head.status(), 200);

    let put = client().put(&url).send().await.expect("works");
    assert_eq!(put.status(), 405);
    assert_eq!(put.headers()["allow"], "GET, HEAD, OPTIONS, POST");

    let options = client()
        .request(reqwest::Method::OPTIONS, &url)
        .send()
        .await
        .expect("works");
    assert_eq!(options.status(), 204);
    assert_eq!(options.headers()["allow"], "GET, HEAD, OPTIONS, POST");

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn state_kv_redirects_and_panics() {
    let (server, base) = start().await;
    let get = |path: &'static str| {
        let base = base.clone();
        async move {
            client()
                .get(format!("{base}{path}"))
                .send()
                .await
                .expect("works")
        }
    };

    assert_eq!(
        get("/api/state").await.text().await.expect("a body"),
        "hello #1"
    );
    assert_eq!(
        get("/api/state").await.text().await.expect("a body"),
        "hello #2"
    );

    let moved = get("/api/moved").await;
    assert_eq!(moved.status(), 308);
    assert_eq!(moved.headers()["location"], "/api/echo/moved");

    let panicked = get("/api/panic").await;
    assert_eq!(panicked.status(), 500);
    assert_eq!(
        panicked.text().await.expect("a body"),
        "Internal Server Error\n"
    );
    // The server is still there.
    assert_eq!(get("/api/sum/1/1").await.text().await.expect("a body"), "2");

    // JavaScript routes live in the same tree.
    let javascript: Value = get("/api/js")
        .await
        .text()
        .await
        .map(|text| serde_json::from_str::<Value>(&text).expect("JSON"))
        .expect("a body");
    assert_eq!(
        javascript,
        json!({ "answeredBy": "javascript", "route": "route" })
    );

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn native_middleware_and_commands() {
    let (server, base) = start().await;
    let get = |path: &'static str, block: bool| {
        let base = base.clone();
        async move {
            let mut request = client().get(format!("{base}{path}"));
            if block {
                request = request.header("x-block", "1");
            }
            request.send().await.expect("works")
        }
    };

    let sum = get("/api/sum/40/2", false).await;
    assert_eq!(sum.headers()["x-native-global"], "yes");
    assert_eq!(sum.headers()["x-api-scope"], "yes");
    assert_eq!(sum.headers()["x-param-a"], "40");

    // Route middleware wraps the JavaScript routes of its directory too.
    let javascript = get("/api/js", false).await;
    assert_eq!(javascript.headers()["x-api-scope"], "yes");
    assert_eq!(javascript.headers()["x-native-global"], "yes");

    let blocked = get("/api/js", true).await;
    assert_eq!(blocked.status(), 403);
    assert_eq!(blocked.headers()["x-blocked"], "yes");
    // The global middleware is outside it and still runs.
    assert_eq!(blocked.headers()["x-native-global"], "yes");

    // Outside its matcher and its directory, neither runs.
    let page = get("/", false).await;
    assert_eq!(page.headers().get("x-native-global"), None);
    assert_eq!(page.headers().get("x-api-scope"), None);

    // JavaScript calls the command module, which reads application state.
    assert_eq!(
        get("/greet", false).await.text().await.expect("a body"),
        "hello, ada"
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn cookies_set_in_native_code_reach_the_response_and_the_rest_of_the_request() {
    let (server, base) = start().await;
    let set_cookies = |response: &reqwest::Response| -> Vec<String> {
        response
            .headers()
            .get_all("set-cookie")
            .iter()
            .map(|value| value.to_str().expect("text").to_owned())
            .collect()
    };

    // Middleware sets one, the native route sees it and sets another.
    let native = client()
        .get(format!("{base}/api/cookies"))
        .header("x-set-theme", "dark mode")
        .send()
        .await
        .expect("works");
    assert_eq!(
        set_cookies(&native),
        ["theme=dark%20mode; Path=/", "visited=yes; Path=/; HttpOnly"]
    );
    let seen: Value = serde_json::from_str(&native.text().await.expect("a body")).expect("JSON");
    assert_eq!(seen, json!({ "theme": "dark mode", "visited": "yes" }));

    // JavaScript sees the cookies as the browser will send them from now
    // on, and its own cookie of the same name goes out last.
    let javascript = client()
        .get(format!("{base}/api/js"))
        .header("cookie", "keep=1; other=2")
        .header("x-set-theme", "dark")
        .header("x-clear-keep", "yes")
        .send()
        .await
        .expect("works");
    assert_eq!(
        set_cookies(&javascript),
        [
            "theme=dark; Path=/",
            "keep=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
            "theme=javascript; Path=/",
        ]
    );
    let body: Value =
        serde_json::from_str(&javascript.text().await.expect("a body")).expect("JSON");
    assert_eq!(body["cookie"], "other=2; theme=dark");

    // Nothing set, nothing sent.
    let plain = client()
        .get(format!("{base}/api/js"))
        .send()
        .await
        .expect("works");
    assert!(set_cookies(&plain).is_empty());

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn url_for_builds_urls_of_routes_the_tree_has() {
    let (server, base) = start().await;
    let links: Value = client()
        .get(format!("{base}/api/links"))
        .send()
        .await
        .expect("works")
        .text()
        .await
        .map(|text| serde_json::from_str::<Value>(&text).expect("JSON"))
        .expect("a body");
    assert_eq!(links["sum"], "/api/sum/40/2");
    assert_eq!(links["echo"], "/api/echo/ada%20l");
    assert_eq!(links["itself"], "/api/links");
    let refused = |name: &str, reason: &str| {
        let text = links[name].as_str().expect("text");
        assert!(
            text.starts_with("refused:") && text.contains(reason),
            "{name}: {text}"
        );
    };
    refused("missing", r#"\"name\" is missing"#);
    refused("unknown", r#"the pattern has no parameter \"page\""#);
    refused("nowhere", "no route answers /api/nowhere");
    refused(
        "other",
        "/api/sum/1/2 is answered by /api/sum/[a:int]/[b:int], not by this pattern",
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn url_for_starts_with_the_base_path() {
    let config = spark::config::AppConfig {
        base_path: "/docs".to_owned(),
        ..spark::config::AppConfig::default()
    };
    let (server, base) = start_with(config).await;
    let links: Value = client()
        .get(format!("{base}/docs/api/links"))
        .send()
        .await
        .expect("works")
        .text()
        .await
        .map(|text| serde_json::from_str::<Value>(&text).expect("JSON"))
        .expect("a body");
    assert_eq!(links["sum"], "/docs/api/sum/40/2");
    server.shutdown().await.expect("the server must stop");
}

/// What the tests of this binary log, from the first test that asks on.
fn captured_logs() -> Arc<Mutex<Vec<u8>>> {
    static LOGS: OnceLock<Arc<Mutex<Vec<u8>>>> = OnceLock::new();
    Arc::clone(LOGS.get_or_init(|| {
        let logs = Arc::new(Mutex::new(Vec::new()));
        let writer = Arc::clone(&logs);
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(move || Captured(Arc::clone(&writer)))
            .init();
        logs
    }))
}

struct Captured(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Captured {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .extend_from_slice(buffer);
        Ok(buffer.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn native_code_that_blocks_its_thread_is_reported() {
    let logs = captured_logs();
    let (server, base) = start_built(spark::config::AppConfig::default(), |builder| {
        builder.warn_blocking(Duration::from_millis(50))
    })
    .await;
    let response = client()
        .get(format!("{base}/api/blocking"))
        .send()
        .await
        .expect("works");
    assert_eq!(response.text().await.expect("a body"), "done");
    let fine = client()
        .get(format!("{base}/api/sum/1/1"))
        .send()
        .await
        .expect("works");
    assert_eq!(fine.text().await.expect("a body"), "2");
    server.shutdown().await.expect("the server must stop");

    let logged =
        String::from_utf8_lossy(&logs.lock().unwrap_or_else(PoisonError::into_inner)).into_owned();
    let warnings: Vec<&str> = logged
        .lines()
        .filter(|line| line.contains("without yielding"))
        .collect();
    assert_eq!(warnings.len(), 1, "{logged}");
    assert!(
        warnings[0].contains("file=api/blocking/route.rs GET"),
        "{logged}"
    );
}
