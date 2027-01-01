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

use http::{Method, StatusCode};
use spark::Spark;
use spark::http::{Request, Response, text};
use spark::routes::Params;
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

fn params(request: &Request) -> Params {
    request
        .extensions()
        .get::<Params>()
        .cloned()
        .unwrap_or_default()
}

async fn thing_by_id(request: Request) -> Response {
    match params(&request).parse::<u32>("id") {
        Ok(id) => text(StatusCode::OK, format!("thing #{id}")),
        Err(error) => text(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

async fn thing_by_name(request: Request) -> Response {
    text(
        StatusCode::OK,
        format!(
            "thing named {}",
            params(&request).get("name").unwrap_or("?")
        ),
    )
}

async fn file(request: Request) -> Response {
    text(
        StatusCode::OK,
        format!("file {}", params(&request).get("path").unwrap_or("?")),
    )
}

async fn create(request: Request) -> Response {
    match request.into_body().collect().await {
        Ok(body) => text(
            StatusCode::CREATED,
            format!("created {}", String::from_utf8_lossy(&body)),
        ),
        Err(error) => text(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

#[tokio::test]
async fn native_routes_answer_before_the_application() {
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        // Registered least specific first: the computed order still tries the
        // integer route before the slug route.
        .route([Method::GET], "/api/things/[name:slug]", thing_by_name)
        .route([Method::GET], "/api/things/[id:int]", thing_by_id)
        .route([Method::GET], "/api/files/[...path]", file)
        .route([Method::POST], "/api/things", create)
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    let get = |path: &str| client().get(format!("{base}{path}")).send();

    let by_id = get("/api/things/42").await.expect("works");
    assert_eq!(by_id.text().await.expect("a body"), "thing #42");
    let by_name = get("/api/things/blue-box").await.expect("works");
    assert_eq!(
        by_name.text().await.expect("a body"),
        "thing named blue-box"
    );
    let nested = get("/api/files/a/b/c.txt").await.expect("works");
    assert_eq!(nested.text().await.expect("a body"), "file a/b/c.txt");

    let created = client()
        .post(format!("{base}/api/things"))
        .body("lamp")
        .send()
        .await
        .expect("works");
    assert_eq!(created.status(), 201);
    assert_eq!(created.text().await.expect("a body"), "created lamp");

    let wrong_method = get("/api/things").await.expect("works");
    assert_eq!(wrong_method.status(), 405);
    assert_eq!(wrong_method.headers()["allow"], "POST");

    let application = get("/missing").await.expect("works");
    assert_eq!(
        application.status(),
        404,
        "unmatched paths reach the application"
    );
    assert_eq!(application.headers()["x-reason"], "gone");

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn an_invalid_pattern_fails_startup() {
    let error = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        .route([Method::GET], "/api/[id:hex]", thing_by_id)
        .isolates(1)
        .start()
        .await
        .err()
        .expect("startup must fail");
    assert!(error.to_string().contains("unknown converter"), "{error}");
}

#[tokio::test]
async fn routes_that_cannot_be_told_apart_fail_startup() {
    let error = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        .route([Method::GET], "/api/things/[id:int]", thing_by_id)
        .route(
            [Method::GET, Method::POST],
            "/api/things/[number=int]",
            thing_by_id,
        )
        .isolates(1)
        .start()
        .await
        .err()
        .expect("startup must fail");
    assert!(
        error.to_string().contains("cannot be told apart"),
        "{error}"
    );
}
