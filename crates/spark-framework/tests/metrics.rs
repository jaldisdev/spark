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
use spark::transport::observability::render;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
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

fn line<'a>(metrics: &'a str, name: &str, label: &str) -> Option<&'a str> {
    metrics
        .lines()
        .find(|line| line.starts_with(name) && line.contains(label))
}

#[tokio::test]
async fn requests_are_counted_by_route_pattern_not_path() {
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture("routed"), fixture("routed").join("index.js"))
        .client_assets(fixture("client"))
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    for path in [
        "/blog/7",
        "/blog/8",
        "/blog/first-post",
        "/robots.txt",
        "/nowhere",
    ] {
        client()
            .get(format!("{base}{path}"))
            .send()
            .await
            .expect("works")
            .bytes()
            .await
            .expect("a body");
    }

    let metrics = render();
    let requests = line(
        &metrics,
        "spark_http_requests_total",
        "route=\"/blog/[id:int]\"",
    )
    .expect("requests for the numbered post route");
    // Two paths, one route, one series.
    assert!(requests.ends_with(" 2"), "{requests}");
    for route in ["/blog/[slug:slug]", "static", "unmatched"] {
        assert!(
            line(
                &metrics,
                "spark_http_requests_total",
                &format!("route=\"{route}\"")
            )
            .is_some(),
            "{route} is counted\n{metrics}"
        );
    }
    assert!(
        line(
            &metrics,
            "spark_render_seconds_count",
            "route=\"/blog/[id:int]\""
        )
        .is_some(),
        "render time is measured\n{metrics}"
    );
    let isolates = line(&metrics, "spark_isolates ", "").expect("the pool is reported");
    assert!(!isolates.ends_with(" 0"), "{isolates}");
    assert!(metrics.contains("spark_isolate_replacements_total"));
    server.shutdown().await.expect("the server must stop");
}
