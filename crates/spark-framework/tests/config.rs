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
use spark::config::{AppConfig, Condition};
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};
use spark_router::Converter;

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/configured")
}

fn server() -> spark::SparkBuilder {
    Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture(), fixture().join("index.js"))
        .isolates(1)
}

fn client() -> reqwest::Client {
    if rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .is_err()
    {
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }
    reqwest::Client::new()
}

fn parsed(value: Value) -> Result<AppConfig, String> {
    let config: AppConfig = serde_json::from_value(value).map_err(|error| error.to_string())?;
    config.validate().map_err(|error| error.to_string())?;
    Ok(config)
}

#[test]
fn the_written_configuration_loads() {
    let config = AppConfig::load(&fixture().join("config.json")).expect("a valid configuration");
    assert_eq!(config.server.port, Some(4000));
    let redirect = config.redirects.first().expect("a redirect");
    assert_eq!(redirect.status_code, 308);
    assert_eq!(
        redirect.has,
        vec![Condition::Cookie {
            key: "session".to_owned(),
            value: None
        }]
    );
}

#[test]
fn an_empty_configuration_is_valid() {
    assert_eq!(parsed(json!({})), Ok(AppConfig::default()));
}

#[test]
fn invalid_configurations_are_refused() {
    let cases = [
        (json!({ "redirect": [] }), "unknown field"),
        (
            json!({ "converters": { "hex": { "pattern": "[0-9a-f", "rank": 30, "type": "text" } } }),
            "converters.hex.pattern",
        ),
        (
            json!({ "converters": { "int": { "pattern": "[0-9]+", "rank": 30, "type": "text" } } }),
            "built-in",
        ),
        (
            json!({ "converters": { "hex": { "pattern": "[0-9a-f]+", "rank": 0, "type": "text" } } }),
            "converters.hex.rank",
        ),
        (
            json!({ "redirects": [{ "source": "/a", "destination": "/b", "statusCode": 200 }] }),
            "redirects[0].statusCode",
        ),
        (
            json!({ "headers": [{ "source": "/", "headers": [{ "key": "bad key", "value": "x" }] }] }),
            "headers[0].headers[0].key",
        ),
        (
            json!({ "rewrites": { "afterFiles": [{ "source": "/a", "destination": "/b", "has": [{ "type": "ip", "value": "x" }] }] } }),
            "unknown variant",
        ),
        (json!({ "server": { "isolates": 0 } }), "server.isolates"),
        (json!({ "environment": ["1PASSWORD"] }), "environment[0]"),
        (
            json!({ "hosts": { "default": ["www.example.com"] } }),
            "src/app/default answers every host",
        ),
        (
            json!({ "hosts": { "Docs": ["docs.example.com"] } }),
            "directory under src/app",
        ),
        (
            json!({ "hosts": { "docs": ["docs.example.com:8080"] } }),
            "without a port",
        ),
        (
            json!({ "hosts": { "docs": ["docs.example.com"], "help": ["docs.example.com"] } }),
            "already one of hosts.docs",
        ),
        (
            json!({ "actions": { "maxBodyBytes": 0 } }),
            "actions.maxBodyBytes",
        ),
        (
            json!({ "actions": { "allowedOrigins": ["https://proxy.example"] } }),
            "actions.allowedOrigins[0]",
        ),
        (json!({ "buildId": "" }), "buildId"),
        (json!({ "basePath": "docs" }), "basePath"),
        (json!({ "basePath": "/docs/" }), "basePath"),
    ];
    for (value, expected) in cases {
        let error = parsed(value.clone()).expect_err(&format!("{value} must be refused"));
        assert!(error.contains(expected), "{value}: {error}");
    }
}

#[tokio::test]
async fn configured_converters_route_requests() {
    let config = AppConfig::load(&fixture().join("config.json")).expect("a valid configuration");
    let server = server()
        .config(config)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    let route = |path: &'static str| {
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
            serde_json::from_str::<Value>(&body).expect("JSON")["route"].clone()
        }
    };

    // `year` ranks before `int`, so four digits are a year and are numbers.
    assert_eq!(
        route("/archive/2024").await["params"],
        json!([["year", 2024]])
    );
    assert_eq!(route("/archive/7").await["params"], json!([["id", 7]]));
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn routes_naming_an_unconfigured_converter_fail_startup() {
    let error = server().start().await.err().expect("startup must fail");
    assert!(error.to_string().contains("year"), "{error}");
}

#[tokio::test]
async fn a_converter_from_rust_and_from_the_configuration_conflicts() {
    let config = AppConfig::load(&fixture().join("config.json")).expect("a valid configuration");
    let error = server()
        .converter("year", Converter::new("[0-9]{4}", 5))
        .config(config)
        .start()
        .await
        .err()
        .expect("startup must fail");
    assert!(error.to_string().contains("\"year\""), "{error}");
}

async fn serve(config: AppConfig) -> (spark::SparkServer, String) {
    let server = server()
        .config(config)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    (server, base)
}

fn configured() -> AppConfig {
    AppConfig::load(&fixture().join("config.json")).expect("a valid configuration")
}

fn not_following() -> reqwest::Client {
    client();
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("a client")
}

async fn json_of(response: reqwest::Response) -> Value {
    let text = response.text().await.expect("a body");
    serde_json::from_str(&text).expect("JSON")
}

fn location(response: &reqwest::Response) -> Option<&str> {
    response
        .headers()
        .get("location")
        .and_then(|value| value.to_str().ok())
}

#[tokio::test]
async fn a_trailing_slash_redirects_to_the_path_without_it() {
    let (server, base) = serve(configured()).await;
    let client = not_following();

    let response = client
        .get(format!("{base}/archive/7/?view=full"))
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 308);
    assert_eq!(location(&response), Some("/archive/7?view=full"));

    let response = client
        .get(format!("{base}/archive//"))
        .send()
        .await
        .expect("works");
    assert_eq!(location(&response), Some("/archive"));

    let response = client.get(format!("{base}/")).send().await.expect("works");
    assert_eq!(response.status(), 200);

    // Without its slashes this would be another site's address.
    let response = client
        .get(format!("{base}//evil.example/"))
        .send()
        .await
        .expect("works");
    assert_ne!(response.status(), 308);
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn the_application_answers_under_its_base_path() {
    let mut config = configured();
    config.base_path = "/docs".to_owned();
    config.redirects = serde_json::from_value(json!([
        { "source": "/old", "destination": "/archive/7", "statusCode": 308 },
        { "source": "/home", "destination": "/", "statusCode": 307 },
    ]))
    .expect("redirects");
    let (server, base) = serve(config).await;
    let client = not_following();

    let response = client
        .get(format!("{base}/docs/archive/7?view=full"))
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 200);
    let body = json_of(response).await;
    assert_eq!(body["route"]["params"], json!([["id", 7]]));
    assert!(
        body["url"]
            .as_str()
            .is_some_and(|url| url.ends_with("/archive/7?view=full") && !url.contains("/docs")),
        "{body}"
    );

    let response = client
        .get(format!("{base}/docs"))
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 200);
    let body = json_of(response).await;
    assert!(
        body["url"].as_str().is_some_and(|url| url.ends_with('/')),
        "{body}"
    );

    for outside in ["/archive/7", "/docsarchive/7", "/"] {
        let response = client
            .get(format!("{base}{outside}"))
            .send()
            .await
            .expect("works");
        assert_eq!(response.status(), 404, "{outside}");
    }

    let response = client
        .get(format!("{base}/docs/old"))
        .send()
        .await
        .expect("works");
    assert_eq!(location(&response), Some("/docs/archive/7"));
    let response = client
        .get(format!("{base}/docs/home"))
        .send()
        .await
        .expect("works");
    assert_eq!(location(&response), Some("/docs"));
    let response = client
        .get(format!("{base}/docs/archive/7/"))
        .send()
        .await
        .expect("works");
    assert_eq!(location(&response), Some("/docs/archive/7"));
    let response = client
        .get(format!("{base}/docs/"))
        .send()
        .await
        .expect("works");
    assert_eq!(location(&response), Some("/docs"));
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn actions_from_other_origins_are_refused_unless_allowed() {
    let mut config = configured();
    config.actions.allowed_origins = vec!["*.proxy.example".to_owned()];
    let (server, base) = serve(config).await;
    let client = client();
    let post = |origin: Option<&str>, site: Option<&str>| {
        let mut request = client
            .post(format!("{base}/archive/7"))
            .header("spark-action", "id")
            .body("[]");
        if let Some(origin) = origin {
            request = request.header("origin", origin);
        }
        if let Some(site) = site {
            request = request.header("sec-fetch-site", site);
        }
        async move { request.send().await.expect("works").status() }
    };

    assert_eq!(post(Some(&base), None).await, 200);
    assert_eq!(post(Some("https://eu.proxy.example"), None).await, 200);
    assert_eq!(post(Some("https://evil.example"), None).await, 403);
    assert_eq!(post(Some("https://a.eu.proxy.example"), None).await, 403);
    assert_eq!(post(Some("null"), None).await, 403);
    assert_eq!(post(None, Some("cross-site")).await, 403);
    assert_eq!(post(None, None).await, 200);

    // Route handlers answer requests from anywhere, as APIs do.
    let response = client
        .post(format!("{base}/upload"))
        .header("origin", "https://evil.example")
        .body("x")
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 200);
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn action_bodies_are_limited() {
    let mut config = configured();
    config.actions.max_body_bytes = 1024;
    let (server, base) = serve(config).await;
    let client = client();

    let response = client
        .post(format!("{base}/archive/7"))
        .body(vec![b'a'; 1024])
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 200);
    let body = json_of(response).await;
    assert_eq!(body["body"], 1024);

    let response = client
        .post(format!("{base}/archive/7"))
        .body(vec![b'a'; 1025])
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 413);

    // Without a length up front, the body is refused once it grows too large.
    let chunks = futures_util::stream::iter(
        (0..4).map(|_| Ok::<_, std::io::Error>(bytes::Bytes::from(vec![b'a'; 512]))),
    );
    let response = client
        .post(format!("{base}/archive/7"))
        .body(reqwest::Body::wrap_stream(chunks))
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 413);

    // A route handler reads its body as it arrives, at its own pace.
    let response = client
        .post(format!("{base}/upload"))
        .body(vec![b'a'; 64 * 1024])
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 200);
    let body = json_of(response).await;
    assert_eq!(body["body"], 64 * 1024);
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn requests_from_another_build_are_refused() {
    let mut config = configured();
    config.build_id = Some("current".to_owned());
    let (server, base) = serve(config).await;
    let client = client();

    let response = client
        .get(format!("{base}/archive/7"))
        .send()
        .await
        .expect("works");
    let body = json_of(response).await;
    assert_eq!(body["build"], "current");

    let response = client
        .get(format!("{base}/archive/7"))
        .header("accept", "text/x-component")
        .header("spark-build", "current")
        .send()
        .await
        .expect("works");
    assert_eq!(response.status(), 200);

    for method in [reqwest::Method::GET, reqwest::Method::POST] {
        let response = client
            .request(method.clone(), format!("{base}/archive/7"))
            .header("accept", "text/x-component")
            .header("spark-build", "earlier")
            .send()
            .await
            .expect("works");
        assert_eq!(response.status(), 409, "{method}");
        assert_eq!(
            response
                .headers()
                .get("spark-build")
                .and_then(|value| value.to_str().ok()),
            Some("current")
        );
    }
    server.shutdown().await.expect("the server must stop");
}
