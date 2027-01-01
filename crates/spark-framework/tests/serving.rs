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

use spark::Spark;
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};

fn client() -> reqwest::Client {
    // Every test builds a client, and only the first install can succeed;
    // the later ones find the same provider already in place.
    if rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .is_err()
    {
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }
    reqwest::Client::new()
}

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/app")
}

async fn start() -> (spark::SparkServer, String) {
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http2,
            ..ServerConfig::default()
        })
        .bundle(fixture(), fixture().join("index.js"))
        .client_assets(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/client"))
        .isolates(2)
        .start()
        .await
        .expect("the server must start");
    let address = *server
        .addresses()
        .first()
        .expect("the server listens somewhere");
    (server, format!("http://{address}"))
}

#[tokio::test]
async fn a_streamed_page_is_served() {
    let (server, base) = start().await;
    let response = client()
        .get(format!("{base}/?page=2"))
        .send()
        .await
        .expect("the request must work");
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["content-type"], "text/plain");
    let host = base.trim_start_matches("http://");
    assert_eq!(
        response.text().await.expect("a body"),
        format!("first,second,{host},?page=2")
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_post_body_reaches_the_handler() {
    let (server, base) = start().await;
    let response = client()
        .post(format!("{base}/echo"))
        .body("hello spark")
        .send()
        .await
        .expect("the request must work");
    assert_eq!(response.text().await.expect("a body"), "POST:hello spark");
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn status_and_headers_come_from_the_handler() {
    let (server, base) = start().await;
    let response = client()
        .get(format!("{base}/missing"))
        .send()
        .await
        .expect("the request must work");
    assert_eq!(response.status(), 404);
    assert_eq!(response.headers()["x-reason"], "gone");
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_throwing_handler_becomes_a_500_without_details() {
    let (server, base) = start().await;
    let response = client()
        .get(format!("{base}/explode"))
        .send()
        .await
        .expect("the request must work");
    assert_eq!(response.status(), 500);
    let body = response.text().await.expect("a body");
    assert!(
        !body.contains("no route"),
        "internals must not leak: {body}"
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_missing_bundle_fails_startup() {
    let error = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture(), fixture().join("missing.js"))
        .isolates(1)
        .start()
        .await
        .err()
        .expect("startup must fail");
    assert!(error.to_string().contains("missing.js"), "{error}");
}

#[tokio::test]
async fn hashed_assets_are_served_as_immutable_files() {
    let (server, base) = start().await;
    let response = client()
        .get(format!("{base}/.build/app-3f9a.js"))
        .send()
        .await
        .expect("the request must work");
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["content-type"], "text/javascript");
    assert!(
        response.headers()["cache-control"]
            .to_str()
            .expect("ascii")
            .contains("immutable")
    );
    assert_eq!(
        response.text().await.expect("a body"),
        "console.log(\"hashed\");\n"
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn public_files_revalidate_and_unknown_paths_reach_the_application() {
    let (server, base) = start().await;
    let robots = client()
        .get(format!("{base}/robots.txt"))
        .send()
        .await
        .expect("works");
    assert_eq!(robots.status(), 200);
    assert!(
        robots.headers()["cache-control"]
            .to_str()
            .expect("ascii")
            .contains("must-revalidate")
    );

    // `public/assets` is the application's own, unhashed, so it revalidates like the rest
    let plain = client()
        .get(format!("{base}/assets/plain.txt"))
        .send()
        .await
        .expect("works");
    assert_eq!(plain.status(), 200);
    assert!(
        plain.headers()["cache-control"]
            .to_str()
            .expect("ascii")
            .contains("must-revalidate")
    );

    let missing = client()
        .get(format!("{base}/.build/nope.js"))
        .send()
        .await
        .expect("works");
    assert_eq!(
        missing.status(),
        500,
        "the fixture application throws for unknown paths"
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_crashing_handler_gets_the_prerendered_error_page() {
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture(), fixture().join("index.js"))
        .error_pages(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/errors"))
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let address = *server.addresses().first().expect("an address");
    let response = client()
        .get(format!("http://{address}/explode"))
        .send()
        .await
        .expect("the request must work");
    assert_eq!(response.status(), 500);
    assert_eq!(
        response.headers()["content-type"],
        "text/html; charset=utf-8"
    );
    assert!(
        response
            .text()
            .await
            .expect("a body")
            .contains("Prerendered failure")
    );
    server.shutdown().await.expect("the server must stop");
}
