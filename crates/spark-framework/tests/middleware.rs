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
use std::sync::{Arc, Mutex};

use http::{HeaderValue, StatusCode};
use spark::Spark;
use spark::http::text;
use spark::middleware::from_fn;
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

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

#[tokio::test]
async fn middleware_wraps_assets_and_the_application_in_order() {
    let trail = Arc::new(Mutex::new(Vec::<String>::new()));
    let record = |label: &'static str| {
        let trail = Arc::clone(&trail);
        from_fn(move |request, next| {
            let trail = Arc::clone(&trail);
            async move {
                trail
                    .lock()
                    .expect("unpoisoned")
                    .push(format!("{label} in"));
                let mut response = next.run(request).await;
                trail
                    .lock()
                    .expect("unpoisoned")
                    .push(format!("{label} out"));
                response
                    .headers_mut()
                    .append("x-layers", HeaderValue::from_static(label));
                response
            }
        })
    };

    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        .client_assets(fixtures().join("client"))
        .middleware(record("outer"))
        .middleware(from_fn(|request, next| async move {
            if request.uri().path() == "/blocked" {
                return text(StatusCode::FORBIDDEN, "no entry\n");
            }
            next.run(request).await
        }))
        .middleware(from_fn(|mut request, next| async move {
            if request.uri().path() == "/old-missing" {
                *request.uri_mut() = "/missing".parse().expect("a valid path");
            }
            next.run(request).await
        }))
        .middleware(record("inner"))
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));

    let page = client()
        .get(format!("{base}/"))
        .send()
        .await
        .expect("works");
    assert_eq!(page.status(), 200);
    let layers: Vec<&str> = page
        .headers()
        .get_all("x-layers")
        .iter()
        .map(|value| value.to_str().expect("ascii"))
        .collect();
    assert_eq!(
        layers,
        ["inner", "outer"],
        "the inner layer touches the response first"
    );
    assert_eq!(
        *trail.lock().expect("unpoisoned"),
        ["outer in", "inner in", "inner out", "outer out"]
    );

    let blocked = client()
        .get(format!("{base}/blocked"))
        .send()
        .await
        .expect("works");
    assert_eq!(blocked.status(), 403);
    assert_eq!(
        blocked.headers().get_all("x-layers").iter().count(),
        1,
        "only the outer layer ran"
    );

    let rewritten = client()
        .get(format!("{base}/old-missing"))
        .send()
        .await
        .expect("works");
    assert_eq!(
        rewritten.status(),
        404,
        "the application answered for the rewritten path"
    );
    assert_eq!(rewritten.headers()["x-reason"], "gone");

    let asset = client()
        .get(format!("{base}/robots.txt"))
        .send()
        .await
        .expect("works");
    assert_eq!(asset.status(), 200);
    assert_eq!(
        asset.headers().get_all("x-layers").iter().count(),
        2,
        "files pass through middleware"
    );

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn middleware_sets_dimensions_the_application_receives() {
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        .middleware(from_fn(|mut request, next| async move {
            spark::dimensions::set(&mut request, "language", "de");
            spark::dimensions::set(&mut request, "region", "at");
            spark::dimensions::set(&mut request, "language", "fr");
            spark::attributes::set(
                &mut request,
                "session",
                serde_json::json!({ "account": "ada", "roles": ["admin"] }),
            )
            .expect("JSON");
            next.run(request).await
        }))
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));

    let context: serde_json::Value = serde_json::from_str(
        &client()
            .get(format!("{base}/context"))
            .send()
            .await
            .expect("works")
            .text()
            .await
            .expect("a body"),
    )
    .expect("JSON");
    assert_eq!(
        context["dimensions"],
        serde_json::json!({ "language": "fr", "region": "at" }),
        "a later value replaces an earlier one"
    );
    assert_eq!(
        context["attributes"],
        serde_json::json!({ "session": { "account": "ada", "roles": ["admin"] } })
    );
    server.shutdown().await.expect("the server must stop");
}

struct Greeting(&'static str);

#[tokio::test]
async fn middleware_reaches_the_application_state() {
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        .state(Greeting("hello from the state"))
        .middleware(from_fn(|mut request, next| async move {
            let greeting = spark::route::state::<Greeting>(&request).expect("registered");
            spark::attributes::set(&mut request, "greeting", greeting.0).expect("JSON");
            assert!(
                spark::route::state::<String>(&request).is_err(),
                "nothing of that type"
            );
            next.run(request).await
        }))
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));

    let context: serde_json::Value = serde_json::from_str(
        &client()
            .get(format!("{base}/context"))
            .send()
            .await
            .expect("works")
            .text()
            .await
            .expect("a body"),
    )
    .expect("JSON");
    assert_eq!(
        context["attributes"],
        serde_json::json!({ "greeting": "hello from the state" })
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn middleware_rewrites_while_the_browser_keeps_its_url() {
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        .middleware(from_fn(|mut request, next| async move {
            spark::route::rewrite(&mut request, "/elsewhere?from=middleware").expect("a path");
            assert!(spark::route::rewrite(&mut request, "not a path").is_err());
            next.run(request).await
        }))
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));

    // The application sees the URL the browser asked for, and where it was rewritten to
    let context: serde_json::Value = serde_json::from_str(
        &client()
            .get(format!("{base}/context"))
            .send()
            .await
            .expect("works")
            .text()
            .await
            .expect("a body"),
    )
    .expect("JSON");
    assert_eq!(context["rewrite"], "/elsewhere?from=middleware");
    server.shutdown().await.expect("the server must stop");
}
