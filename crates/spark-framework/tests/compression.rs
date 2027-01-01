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

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use spark::Spark;
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};

fn client() -> reqwest::Client {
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

async fn start(assets: &Path) -> (spark::SparkServer, String) {
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture(), fixture().join("index.js"))
        .client_assets(assets)
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let address = *server.addresses().first().expect("an address");
    (server, format!("http://{address}"))
}

const SCRIPT: &str = "console.log('spark');\n";

/// A client directory with a script, its precompressed brotli variant and a
/// public text file without one.
fn assets() -> tempfile::TempDir {
    let directory = tempfile::tempdir().expect("a temporary directory");
    let script = SCRIPT.repeat(200);
    std::fs::create_dir(directory.path().join("assets")).expect("a directory");
    std::fs::write(directory.path().join("assets/app-1a2b.js"), &script).expect("written");
    let mut compressed = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut compressed, 4096, 11, 22);
        writer.write_all(script.as_bytes()).expect("compressed");
    }
    std::fs::write(directory.path().join("assets/app-1a2b.js.br"), compressed).expect("written");
    std::fs::write(directory.path().join("notes.txt"), "note ".repeat(500)).expect("written");
    directory
}

fn unbrotli(bytes: &[u8]) -> String {
    let mut output = Vec::new();
    brotli::BrotliDecompress(&mut std::io::Cursor::new(bytes), &mut output).expect("brotli");
    String::from_utf8(output).expect("text")
}

fn ungzip(bytes: &[u8]) -> String {
    let mut decoder = flate2::write::GzDecoder::new(Vec::new());
    decoder.write_all(bytes).expect("gzip");
    // A body still streaming has no gzip trailer yet; what arrived so far
    // decodes all the same.
    decoder.flush().expect("flushed");
    String::from_utf8(decoder.get_ref().clone()).expect("text")
}

#[tokio::test]
async fn precompressed_variants_are_sent_to_clients_that_accept_them() {
    let assets = assets();
    let (server, base) = start(assets.path()).await;
    let url = format!("{base}/assets/app-1a2b.js");

    let brotli = client()
        .get(&url)
        .header("accept-encoding", "gzip, br")
        .send()
        .await
        .expect("works");
    assert_eq!(brotli.headers()["content-encoding"], "br");
    assert_eq!(brotli.headers()["content-type"], "text/javascript");
    assert_eq!(brotli.headers()["vary"], "accept-encoding");
    let body = brotli.bytes().await.expect("a body");
    assert_eq!(unbrotli(&body), SCRIPT.repeat(200));

    // No gzip variant was built, so gzip is produced as the file is sent.
    let gzip = client()
        .get(&url)
        .header("accept-encoding", "gzip")
        .send()
        .await
        .expect("works");
    assert_eq!(gzip.headers()["content-encoding"], "gzip");
    assert_eq!(gzip.headers().get("content-length"), None);
    assert_eq!(
        ungzip(&gzip.bytes().await.expect("a body")),
        SCRIPT.repeat(200)
    );

    let plain = client().get(&url).send().await.expect("works");
    assert_eq!(plain.headers().get("content-encoding"), None);
    assert_eq!(plain.headers()["vary"], "accept-encoding");
    assert_eq!(plain.text().await.expect("a body"), SCRIPT.repeat(200));

    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn an_unchanged_file_is_not_sent_again() {
    let assets = assets();
    let (server, base) = start(assets.path()).await;
    let url = format!("{base}/notes.txt");
    let first = client().get(&url).send().await.expect("works");
    let last_modified = first.headers()["last-modified"].clone();

    let again = client()
        .get(&url)
        .header("if-modified-since", last_modified)
        .send()
        .await
        .expect("works");
    assert_eq!(again.status(), 304);
    assert_eq!(
        again.headers()["cache-control"],
        "public, max-age=0, must-revalidate"
    );
    assert!(again.bytes().await.expect("a body").is_empty());

    let stale = client()
        .get(&url)
        .header("if-modified-since", "Thu, 01 Jan 1970 00:00:00 GMT")
        .send()
        .await
        .expect("works");
    assert_eq!(stale.status(), 200);
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn a_streamed_page_is_compressed_without_holding_it_back() {
    let assets = assets();
    let (server, base) = start(assets.path()).await;
    let started = Instant::now();
    let mut response = client()
        .get(format!("{base}/slow"))
        .header("accept-encoding", "gzip")
        .send()
        .await
        .expect("works");
    assert_eq!(response.headers()["content-encoding"], "gzip");

    let first = response.chunk().await.expect("works").expect("a chunk");
    assert!(
        started.elapsed() < Duration::from_millis(400),
        "the shell arrived only after {:?}",
        started.elapsed()
    );
    assert_eq!(ungzip(&first), "<p>shell</p>");

    let mut body = first.to_vec();
    while let Some(chunk) = response.chunk().await.expect("works") {
        body.extend_from_slice(&chunk);
    }
    assert_eq!(ungzip(&body), "<p>shell</p><p>late</p>");
    server.shutdown().await.expect("the server must stop");
}

#[tokio::test]
async fn binary_formats_are_left_alone() {
    let assets = assets();
    let (server, base) = start(assets.path()).await;
    let response = client()
        .get(format!("{base}/large"))
        .header("accept-encoding", "br, gzip")
        .send()
        .await
        .expect("works");
    assert_eq!(response.headers().get("content-encoding"), None);
    assert_eq!(response.headers().get("vary"), None);
    server.shutdown().await.expect("the server must stop");
}
