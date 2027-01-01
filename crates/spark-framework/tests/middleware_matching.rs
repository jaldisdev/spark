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
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn builder(name: &str) -> spark::SparkBuilder {
    Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture(name), fixture(name).join("index.js"))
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

#[tokio::test]
async fn the_server_selects_the_middleware_whose_matchers_apply() {
    let server = builder("middlewared")
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    let context = |path: &'static str, cookie: Option<&'static str>| {
        let base = base.clone();
        async move {
            let mut request = client().get(format!("{base}{path}"));
            if let Some(cookie) = cookie {
                request = request.header("cookie", cookie);
            }
            let body = request
                .send()
                .await
                .expect("works")
                .text()
                .await
                .expect("a body");
            serde_json::from_str::<Value>(&body).expect("JSON")
        }
    };

    assert_eq!(context("/", None).await["middleware"], json!([0]));
    assert_eq!(context("/admin", None).await["middleware"], json!([0, 1]));
    assert_eq!(
        context("/admin/users/7", None).await["middleware"],
        json!([0, 1])
    );
    assert_eq!(context("/blog/7", None).await["middleware"], json!([0]));
    assert_eq!(
        context("/blog/7", Some("staff=1")).await["middleware"],
        json!([0, 1])
    );

    // Middleware that rewrites asks the server where the new path leads.
    let resolved = context("/resolve?path=/blog/42", None).await;
    assert_eq!(resolved["params"], json!([["id", 42]]));
    assert_eq!(context("/resolve?path=/nowhere", None).await, Value::Null);

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_matcher_naming_an_unknown_converter_fails_startup() {
    let error = builder("unmatchable")
        .start()
        .await
        .err()
        .expect("startup must fail");
    assert!(
        error
            .to_string()
            .contains("middleware[0].matcher[0].source"),
        "{error}"
    );
}
