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
use spark::config::AppConfig;
use spark::rules::{Facts, Phase, Rules};
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};
use spark::{Spark, SparkServer};
use spark_router::Converters;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn config(value: Value) -> AppConfig {
    serde_json::from_value(value).expect("a configuration")
}

fn rules(value: Value) -> Rules {
    Rules::new(&config(value), &Converters::default()).expect("valid rules")
}

fn facts(path: &str, query: Option<&str>, headers: &[(&str, &str)]) -> Facts {
    Facts {
        path: path.to_owned(),
        query: query.map(str::to_owned),
        host: Some("example.com".to_owned()),
        headers: headers
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect(),
    }
}

#[test]
fn redirects_fill_in_captures_and_keep_the_query() {
    let rules = rules(json!({ "redirects": [
        { "source": "/old/[...rest]", "destination": "/new/[...rest]?via=old", "statusCode": 308 },
        { "source": "/posts/[id:int]", "destination": "https://blog.example.com/[id]", "statusCode": 301 },
    ]}));

    let redirect = rules
        .redirect(&facts("/old/a/b%20c", Some("via=x&page=2"), &[]))
        .expect("a redirect");
    assert_eq!(redirect.status, 308);
    // The destination's own `via` wins over the request's.
    assert_eq!(redirect.location, "/new/a/b%20c?via=old&page=2");

    let external = rules
        .redirect(&facts("/posts/42", None, &[]))
        .expect("a redirect");
    assert_eq!(external.location, "https://blog.example.com/42");
    assert_eq!(rules.redirect(&facts("/posts/latest", None, &[])), None);
}

#[test]
fn conditions_gate_rules_and_capture_values() {
    let rules = rules(json!({ "redirects": [
        {
            "source": "/me",
            "destination": "/users/[user]/[plan]",
            "statusCode": 307,
            "has": [
                { "type": "cookie", "key": "user" },
                { "type": "header", "key": "X-Plan", "value": "(?<plan>free|pro)" },
            ],
        },
        {
            "source": "/",
            "destination": "/welcome",
            "statusCode": 307,
            "missing": [{ "type": "cookie", "key": "session" }],
        },
        {
            "source": "/shop",
            "destination": "https://[region].shop.example.com/",
            "statusCode": 302,
            "has": [{ "type": "host", "value": "(?<region>eu|us)\\.example\\.com" }],
        },
    ]}));

    let both = facts(
        "/me",
        None,
        &[("cookie", "theme=dark; user=ada%20l"), ("x-plan", "pro")],
    );
    assert_eq!(
        rules.redirect(&both).map(|redirect| redirect.location),
        Some("/users/ada%20l/pro".to_owned())
    );
    let wrong_plan = facts("/me", None, &[("cookie", "user=ada"), ("x-plan", "gold")]);
    assert_eq!(rules.redirect(&wrong_plan), None);

    assert!(rules.redirect(&facts("/", None, &[])).is_some());
    assert_eq!(
        rules.redirect(&facts("/", None, &[("cookie", "session=1")])),
        None
    );

    let mut regional = facts("/shop", None, &[]);
    regional.host = Some("eu.example.com".to_owned());
    assert_eq!(
        rules.redirect(&regional).map(|redirect| redirect.location),
        Some("https://eu.shop.example.com/".to_owned())
    );
}

#[test]
fn header_rules_all_apply_in_order() {
    let rules = rules(json!({ "headers": [
        { "source": "/[...path]", "headers": [{ "key": "x-frame-options", "value": "DENY" }] },
        { "source": "/blog/[slug]", "headers": [
            { "key": "x-slug", "value": "[slug]" },
            { "key": "x-frame-options", "value": "SAMEORIGIN" },
        ]},
    ]}));
    let found: Vec<(String, String)> = rules
        .headers(&facts("/blog/hello%20world", None, &[]))
        .into_iter()
        .map(|(name, value)| (name.to_string(), value.to_str().expect("text").to_owned()))
        .collect();
    assert_eq!(
        found,
        vec![
            ("x-frame-options".to_owned(), "DENY".to_owned()),
            ("x-slug".to_owned(), "hello world".to_owned()),
            ("x-frame-options".to_owned(), "SAMEORIGIN".to_owned()),
        ]
    );
}

#[test]
fn rewrites_are_looked_up_by_phase() {
    let rules = rules(json!({ "rewrites": {
        "beforeFiles": [{ "source": "/a", "destination": "/b" }],
        "fallback": [{ "source": "/[name]", "destination": "/profiles/[name]?tab=[name]" }],
    }}));
    let request = facts("/a", None, &[]);
    assert_eq!(
        rules.rewrite(Phase::BeforeFiles, &request),
        Some("/b".to_owned())
    );
    assert_eq!(rules.rewrite(Phase::AfterFiles, &request), None);
    assert_eq!(
        rules.rewrite(Phase::Fallback, &facts("/a%20b", None, &[])),
        Some("/profiles/a%20b?tab=a%20b".to_owned())
    );
}

#[test]
fn invalid_rules_are_refused() {
    let cases = [
        (
            json!({ "redirects": [{ "source": "/a", "destination": "/[id]", "statusCode": 308 }] }),
            "redirects[0].destination: [id] is not captured",
        ),
        (
            json!({ "redirects": [{ "source": "/a/[id:hex]", "destination": "/", "statusCode": 308 }] }),
            "redirects[0].source",
        ),
        (
            json!({ "rewrites": { "afterFiles": [{ "source": "/a", "destination": "https://example.com/" }] } }),
            "rewrites.afterFiles[0].destination",
        ),
        (
            json!({ "headers": [{ "source": "/", "headers": [{ "key": "x", "value": "y" }], "has": [{ "type": "header", "key": "x", "value": "(" }] }] }),
            "headers[0].has[0].value",
        ),
        (
            // A missing condition never matches, so it has nothing to capture.
            json!({ "redirects": [{ "source": "/a", "destination": "/[user]", "statusCode": 308, "missing": [{ "type": "cookie", "key": "user" }] }] }),
            "[user] is not captured",
        ),
    ];
    for (value, expected) in cases {
        let error = Rules::new(&config(value.clone()), &Converters::default())
            .err()
            .expect("the rules must be refused")
            .to_string();
        assert!(error.contains(expected), "{value}: {error}");
    }
}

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

async fn serve(value: Value) -> SparkServer {
    Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture("ruled"), fixture("ruled").join("index.js"))
        .client_assets(fixture("client"))
        .config(config(value))
        .isolates(1)
        .start()
        .await
        .expect("the server must start")
}

fn site_rules() -> Value {
    json!({
        "redirects": [
            { "source": "/old/[slug]", "destination": "/blog/[slug]", "statusCode": 308 },
        ],
        "rewrites": {
            "beforeFiles": [{ "source": "/legacy/[...rest]", "destination": "/docs/[...rest]" }],
            "afterFiles": [
                { "source": "/robots.txt", "destination": "/about" },
                { "source": "/about", "destination": "/docs/about" },
                { "source": "/blog/[slug]", "destination": "/docs/[slug]?from=blog" },
            ],
            "fallback": [{ "source": "/[name]", "destination": "/blog/[name]?from=fallback" }],
        },
        "headers": [
            { "source": "/[[...path]]", "headers": [{ "key": "x-site", "value": "spark" }] },
        ],
    })
}

#[tokio::test]
async fn the_pipeline_applies_each_phase_in_its_place() {
    let server = serve(site_rules()).await;
    let base = format!("http://{}", server.addresses().first().expect("an address"));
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
    let rendered = |path: &'static str| async move {
        let response = get(path).await;
        assert_eq!(response.status(), 200, "{path}");
        assert_eq!(response.headers()["x-site"], "spark", "{path}");
        serde_json::from_str::<Value>(&response.text().await.expect("a body")).expect("JSON")
    };

    let redirected = get("/old/hello?page=2").await;
    assert_eq!(redirected.status(), 308);
    assert_eq!(redirected.headers()["location"], "/blog/hello?page=2");
    assert_eq!(redirected.headers()["x-site"], "spark");

    // Before files: the application sees the browser's URL and where it led.
    let legacy = rendered("/legacy/a/b").await;
    assert!(
        legacy["url"]
            .as_str()
            .expect("a URL")
            .ends_with("/legacy/a/b")
    );
    assert_eq!(legacy["context"]["rewrite"], "/docs/a/b");
    assert_eq!(
        legacy["context"]["route"]["params"],
        json!([["rest", ["a", "b"]]])
    );

    // After files: a static file and a route of fixed text are not rewritten.
    let robots = get("/robots.txt").await;
    assert_eq!(robots.headers()["content-type"], "text/plain");
    assert_eq!(robots.headers()["x-site"], "spark");
    let about = rendered("/about").await;
    assert_eq!(about["context"].get("rewrite"), None);
    // A dynamic route is.
    let blog = rendered("/blog/hello").await;
    assert_eq!(blog["context"]["rewrite"], "/docs/hello?from=blog");

    // Fallback: only when no route matched.
    let unknown = rendered("/whoever?x=1").await;
    assert_eq!(
        unknown["context"]["rewrite"],
        "/blog/whoever?from=fallback&x=1"
    );
    assert_eq!(
        unknown["context"]["route"]["params"],
        json!([["slug", "whoever"]])
    );
    let home = rendered("/").await;
    assert_eq!(home["context"].get("rewrite"), None);

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_rule_naming_an_unknown_converter_fails_startup() {
    let error = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture("ruled"), fixture("ruled").join("index.js"))
        .config(config(json!({ "headers": [
            { "source": "/[id:hex]", "headers": [{ "key": "x", "value": "y" }] },
        ]})))
        .isolates(1)
        .start()
        .await
        .err()
        .expect("startup must fail");
    assert!(error.to_string().contains("headers[0].source"), "{error}");
}
