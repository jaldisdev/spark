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

#![allow(clippy::expect_used, clippy::panic, clippy::print_stderr)]

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use spark::cache::Invalidations;
use spark::kv::Kv;
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};
use spark::{Spark, SparkServer};

struct RedisServer {
    child: Child,
    url: String,
}

impl Drop for RedisServer {
    fn drop(&mut self) {
        if let Err(error) = self.child.kill() {
            eprintln!("stopping redis-server failed: {error}");
        }
        if let Err(error) = self.child.wait() {
            eprintln!("waiting for redis-server failed: {error}");
        }
    }
}

async fn redis_server() -> Option<RedisServer> {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("a free port")
        .port();
    let child = match Command::new("redis-server")
        .args([
            "--port",
            &port.to_string(),
            "--save",
            "",
            "--appendonly",
            "no",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            eprintln!("skipping: redis-server could not start ({error})");
            return None;
        }
    };
    let server = RedisServer {
        child,
        url: format!("redis://127.0.0.1:{port}"),
    };
    for _ in 0..100 {
        if tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
        {
            return Some(server);
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("redis-server did not start listening");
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

async fn serve(kv: Kv) -> (SparkServer, String) {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stored");
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(&fixture, fixture.join("index.js"))
        .kv(kv)
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    (server, base)
}

async fn get(url: String) -> String {
    let response = client().get(url).send().await.expect("works");
    assert!(response.status().is_success(), "{}", response.status());
    response.text().await.expect("a body")
}

#[tokio::test]
async fn server_javascript_reads_and_writes_the_store() {
    let (server, base) = serve(Kv::memory()).await;
    assert_eq!(get(format!("{base}/get?key=greeting")).await, "null");
    get(format!("{base}/set?key=greeting&value=%22hi%22")).await;
    assert_eq!(
        get(format!("{base}/get?key=greeting")).await,
        "\"\\\"hi\\\"\""
    );
    assert_eq!(get(format!("{base}/delete?key=greeting")).await, "true");
    assert_eq!(get(format!("{base}/get?key=greeting")).await, "null");
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn instances_sharing_redis_share_data_and_invalidations() {
    let Some(redis) = redis_server().await else {
        return;
    };
    let (first, first_base) = serve(Kv::connect(&redis.url).await.expect("connected")).await;
    let (second, second_base) = serve(Kv::connect(&redis.url).await.expect("connected")).await;
    get(format!("{first_base}/set?key=greeting&value=shared")).await;
    assert_eq!(
        get(format!("{second_base}/get?key=greeting")).await,
        "\"shared\""
    );

    // An instance watching for invalidations sees one made through a server.
    let watcher = Invalidations::start(Kv::connect(&redis.url).await.expect("connected"))
        .await
        .expect("started");
    let tags = vec!["catalog".to_owned()];
    let before = watcher.stamp(&tags);
    let shared_before = watcher.shared_stamp(&tags).await.expect("read");
    get(format!("{second_base}/invalidate?tag=catalog")).await;
    assert_ne!(
        watcher.shared_stamp(&tags).await.expect("read"),
        shared_before
    );
    let mut changed = false;
    for _ in 0..100 {
        if watcher.stamp(&tags) != before {
            changed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(changed, "the invalidation never arrived");

    first.shutdown().await.expect("the server must stop");
    second.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_prefix_separates_applications_on_one_server() {
    let Some(redis) = redis_server().await else {
        return;
    };
    let kv = Kv::connect(&redis.url).await.expect("connected");
    let (first, first_base) = serve(kv.clone().with_prefix("first:")).await;
    let (second, second_base) = serve(kv.with_prefix("second:")).await;
    get(format!("{first_base}/set?key=greeting&value=mine")).await;
    assert_eq!(get(format!("{second_base}/get?key=greeting")).await, "null");
    first.shutdown().await.expect("the server must stop");
    second.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn spark_revalidate_invalidates_for_every_server_sharing_the_store() {
    let Some(redis) = redis_server().await else {
        return;
    };
    let build = tempfile::tempdir().expect("a directory");
    std::fs::create_dir_all(build.path().join("production")).expect("created");
    std::fs::write(
        build.path().join("production/config.json"),
        r#"{ "kv": { "prefix": "shop:" } }"#,
    )
    .expect("written");
    let connect = || async { Kv::connect(&redis.url).await.expect("connected") };
    let watcher = Invalidations::start(connect().await.with_prefix("shop:"))
        .await
        .expect("started");
    let neighbour = Invalidations::start(connect().await.with_prefix("blog:"))
        .await
        .expect("started");
    let tags = ["catalog", "layout:/blog", "path:/news"].map(str::to_owned);
    let before: Vec<_> = tags
        .iter()
        .map(|tag| watcher.stamp(std::slice::from_ref(tag)))
        .collect();
    let neighbour_before = neighbour.shared_stamp(&tags).await.expect("read");

    let output = Command::new(env!("CARGO_BIN_EXE_spark"))
        .args(["revalidate", "--tag", "catalog", "--layout", "/blog/"])
        .args(["--path", "news", "--kv", &redis.url, "--build"])
        .arg(build.path())
        .output()
        .expect("spark ran");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "revalidated catalog, layout:/blog, path:/news"
    );

    // Each tag on its own, so one late message cannot hide another missing.
    for (tag, before) in tags.iter().zip(before) {
        let mut changed = false;
        for _ in 0..100 {
            if watcher.stamp(std::slice::from_ref(tag)) != before {
                changed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(changed, "the invalidation of {tag} never arrived");
    }
    // An application with another prefix on the same server is left alone.
    assert_eq!(
        neighbour.shared_stamp(&tags).await.expect("read"),
        neighbour_before
    );
}

#[test]
fn spark_revalidate_refuses_without_a_shared_store() {
    let output = Command::new(env!("CARGO_BIN_EXE_spark"))
        .args(["revalidate", "--tag", "catalog"])
        .env_remove("SPARK_KV_URL")
        .output()
        .expect("spark ran");
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("shared key-value store"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
