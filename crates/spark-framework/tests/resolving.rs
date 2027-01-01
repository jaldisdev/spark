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

use serde_json::{Value, json};
use spark::Spark;
use spark::middleware::from_fn;
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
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

fn server(name: &str) -> spark::SparkBuilder {
    Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture(name), fixture(name).join("index.js"))
        .isolates(1)
}

#[tokio::test]
async fn the_handler_receives_the_resolved_route() {
    let server = server("routed")
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    let context = |path: &'static str| {
        let base = base.clone();
        async move {
            let body = client()
                .get(format!("{base}{path}"))
                .send()
                .await
                .expect("works")
                .text()
                .await
                .expect("a body");
            serde_json::from_str::<Value>(&body).expect("JSON")
        }
    };

    let numbered = context("/blog/7").await;
    assert_eq!(numbered["route"]["leaf"], "page");
    assert_eq!(numbered["route"]["params"], json!([["id", 7]]));
    assert_eq!(
        numbered["route"]["root"]["children"]["node"]["children"]["node"]["files"]["page"],
        "blog/[id:int]/page.tsx"
    );

    let slugged = context("/blog/first-post").await;
    assert_eq!(slugged["route"]["params"], json!([["slug", "first-post"]]));

    let products = context("/products").await;
    let shop = &products["route"]["root"]["children"]["node"];
    assert_eq!(shop["segment"], "(shop)");
    assert_eq!(
        shop["slots"]["cart"],
        json!({ "kind": "unmatched", "default": "(shop)/@cart/default.tsx" })
    );

    // Without a route, the request still names the tree whose root says so.
    assert_eq!(
        context("/nowhere").await,
        json!({ "route": null, "tree": "" })
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_bundle_with_an_ambiguous_tree_fails_startup() {
    let error = server("conflicting")
        .start()
        .await
        .err()
        .expect("startup must fail");
    assert!(error.to_string().contains("both answer"), "{error}");
}

#[tokio::test]
async fn a_configured_host_is_answered_by_its_own_tree() {
    let config: spark::config::AppConfig = serde_json::from_value(
        serde_json::json!({ "hosts": { "docs": ["docs.example.com"], "standalone": [] } }),
    )
    .expect("a valid configuration");
    let server = server("hosted")
        .config(config)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    let leaf = |host: &'static str, path: &'static str| {
        let base = base.clone();
        async move {
            let body = client()
                .get(format!("{base}{path}"))
                .header("host", host)
                .send()
                .await
                .expect("works")
                .text()
                .await
                .expect("a body");
            let context: Value = serde_json::from_str(&body).expect("JSON");
            let mut node = context["route"]["root"].clone();
            while node["leaf"].is_null() {
                node = node["children"]["node"].clone();
            }
            node["files"]["page"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        }
    };
    assert_eq!(
        leaf("www.example.com", "/about").await,
        "default/about/page.tsx"
    );
    assert_eq!(leaf("www.example.com:8080", "/").await, "default/page.tsx");
    assert_eq!(leaf("docs.example.com:8080", "/").await, "docs/page.tsx");
    assert_eq!(
        leaf("Docs.Example.com", "/about").await,
        "docs/[...slug]/page.tsx"
    );
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn middleware_assigns_a_tree_to_hosts_no_configuration_lists() {
    let config: spark::config::AppConfig = serde_json::from_value(
        json!({ "hosts": { "docs": ["docs.example.com"], "standalone": [] } }),
    )
    .expect("a valid configuration");
    let server = server("hosted")
        .config(config)
        // A customer's own domain, as a registry lookup would recognise it
        .middleware(from_fn(|mut request, next| async move {
            let customer = request
                .headers()
                .get("host")
                .and_then(|host| host.to_str().ok())
                .is_some_and(|host| host.ends_with(".customer.example"));
            if customer {
                spark::hosts::answer_with(&mut request, "standalone");
            }
            next.run(request).await
        }))
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    let context = |host: &'static str, path: &'static str| {
        let base = base.clone();
        async move {
            let body = client()
                .get(format!("{base}{path}"))
                .header("host", host)
                .send()
                .await
                .expect("works")
                .text()
                .await
                .expect("a body");
            serde_json::from_str::<Value>(&body).expect("JSON")
        }
    };

    let customer = context("shop.customer.example", "/").await;
    assert_eq!(customer["route"]["host"], "standalone");
    assert_eq!(
        customer["route"]["root"]["files"]["page"],
        "standalone/page.tsx"
    );
    assert_eq!(customer["tree"], "standalone");
    // Only the assigned tree answers: the app's routes are not there.
    let missing = context("shop.customer.example", "/about").await;
    assert_eq!(missing["route"], Value::Null);
    assert_eq!(missing["tree"], "standalone");

    // Every other host keeps the app, the default tree.
    let app = context("www.example.com", "/about").await;
    assert_eq!(app["route"]["host"], Value::Null);
    assert_eq!(app["tree"], "default");
    server.shutdown().await.expect("the server must stop");
}
