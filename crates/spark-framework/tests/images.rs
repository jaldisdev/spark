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

use std::path::{Path, PathBuf};

use image::{
    DynamicImage, GenericImageView, ImageFormat as Encoding, Rgb, RgbImage, Rgba, RgbaImage,
};
use spark::Spark;
use spark::config::AppConfig;
use spark::images::{ImageBackend, ImageFormat, ImageRequest, RustImages};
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

fn photo() -> DynamicImage {
    DynamicImage::ImageRgb8(RgbImage::from_fn(800, 600, |x, y| {
        Rgb([(x % 256) as u8, (y % 256) as u8, 128])
    }))
}

fn encoded(image: &DynamicImage, format: Encoding) -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut bytes, format)
        .expect("the test image encodes");
    bytes.into_inner()
}

fn write_sources(directory: &Path) {
    std::fs::write(
        directory.join("photo.jpg"),
        encoded(&photo(), Encoding::Jpeg),
    )
    .expect("written");
    let logo = DynamicImage::ImageRgba8(RgbaImage::from_fn(200, 100, |x, _| {
        Rgba([255, 0, 0, if x < 100 { 255 } else { 0 }])
    }));
    std::fs::write(directory.join("logo.png"), encoded(&logo, Encoding::Png)).expect("written");
    std::fs::write(
        directory.join("moving.gif"),
        encoded(&photo(), Encoding::Gif),
    )
    .expect("written");
    std::fs::write(
        directory.join("icon.svg"),
        "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
    )
    .expect("written");
}

fn check_backend(backend: &dyn ImageBackend) {
    let source = encoded(&photo(), Encoding::Jpeg);
    for format in [ImageFormat::Webp, ImageFormat::Jpeg, ImageFormat::Png] {
        let output = backend
            .transform(
                &source,
                &ImageRequest {
                    width: 400,
                    quality: 75,
                    format,
                },
            )
            .expect("the transform works");
        let image = image::load_from_memory(&output).expect("the output decodes");
        assert_eq!(image.dimensions(), (400, 300), "{format:?}");
    }
    let unchanged = backend
        .transform(
            &source,
            &ImageRequest {
                width: 3840,
                quality: 75,
                format: ImageFormat::Webp,
            },
        )
        .expect("the transform works");
    assert_eq!(
        image::load_from_memory(&unchanged)
            .expect("decodes")
            .dimensions(),
        (800, 600),
        "images are never enlarged"
    );
    assert!(
        backend
            .transform(
                b"not an image",
                &ImageRequest {
                    width: 400,
                    quality: 75,
                    format: ImageFormat::Webp
                }
            )
            .is_err()
    );
}

#[test]
fn the_rust_backend_resizes_and_encodes() {
    check_backend(&RustImages);
    assert!(!RustImages.writes(ImageFormat::Avif));
}

#[cfg(feature = "libvips")]
#[test]
fn the_libvips_backend_resizes_and_encodes() {
    check_backend(&spark::images::Libvips::new(false).expect("libvips starts"));
}

#[tokio::test]
async fn the_endpoint_serves_resized_images() {
    let root = tempfile::tempdir().expect("a temporary directory");
    let client_files = root.path().join("client");
    std::fs::create_dir_all(&client_files).expect("created");
    write_sources(&client_files);
    let cache = root.path().join("cache");
    let config: AppConfig = serde_json::from_value(serde_json::json!({
        "images": {
            "deviceSizes": [640, 3840],
            "imageSizes": [128],
            "qualities": [60, 75],
            "remotePatterns": [{ "protocol": "http", "hostname": "127.0.0.1", "pathname": "/**" }],
        }
    }))
    .expect("a valid config");
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        .client_assets(&client_files)
        .image_cache(&cache)
        .config(config)
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    let get = |query: String, accept: &'static str| {
        let request = client()
            .get(format!("{base}/_spark/image?{query}"))
            .header("accept", accept);
        async move { request.send().await.expect("works") }
    };
    let webp = "image/avif,image/webp,*/*";

    let resized = get("url=%2Fphoto.jpg&w=640&q=75".to_owned(), webp).await;
    assert_eq!(resized.status(), 200);
    assert_eq!(resized.headers()["content-type"], "image/webp");
    assert_eq!(resized.headers()["vary"], "accept");
    assert_eq!(
        resized.headers()["cache-control"],
        "public, max-age=14400, must-revalidate"
    );
    let etag = resized.headers()["etag"].clone();
    let bytes = resized.bytes().await.expect("a body");
    assert_eq!(
        image::load_from_memory(&bytes)
            .expect("decodes")
            .dimensions(),
        (640, 480)
    );
    assert!(
        std::fs::read_dir(&cache).expect("the cache exists").count() >= 2,
        "the result and its metadata are kept"
    );

    let again = client()
        .get(format!("{base}/_spark/image?url=%2Fphoto.jpg&w=640&q=75"))
        .header("accept", webp)
        .header("if-none-match", etag)
        .send()
        .await
        .expect("works");
    assert_eq!(again.status(), 304);

    let jpeg = get("url=/photo.jpg&w=128&q=60".to_owned(), "image/*").await;
    assert_eq!(jpeg.headers()["content-type"], "image/jpeg");
    let bytes = jpeg.bytes().await.expect("a body");
    assert_eq!(
        image::load_from_memory(&bytes)
            .expect("decodes")
            .dimensions(),
        (128, 96)
    );

    let transparent = get("url=/logo.png&w=128&q=75".to_owned(), "image/png").await;
    assert_eq!(transparent.headers()["content-type"], "image/png");
    let logo =
        image::load_from_memory(&transparent.bytes().await.expect("a body")).expect("decodes");
    assert_eq!(logo.dimensions(), (128, 64));
    assert_eq!(logo.get_pixel(120, 10)[3], 0, "transparency survives");

    let larger = get("url=/photo.jpg&w=3840&q=75".to_owned(), webp).await;
    let bytes = larger.bytes().await.expect("a body");
    assert_eq!(
        image::load_from_memory(&bytes)
            .expect("decodes")
            .dimensions(),
        (800, 600)
    );

    let animation = get("url=/moving.gif&w=640&q=75".to_owned(), webp).await;
    assert_eq!(animation.headers()["content-type"], "image/gif");
    assert_eq!(
        animation.bytes().await.expect("a body").as_ref(),
        std::fs::read(client_files.join("moving.gif")).expect("read")
    );

    let remote = get(
        format!("url={}&w=128&q=75", percent(&format!("{base}/photo.jpg"))),
        webp,
    )
    .await;
    assert_eq!(remote.status(), 200);
    assert_eq!(remote.headers()["content-type"], "image/webp");

    for (query, status) in [
        ("url=/photo.jpg&w=500&q=75", 400),
        ("url=/photo.jpg&w=640&q=50", 400),
        ("w=640&q=75", 400),
        (
            "url=https%3A%2F%2Felsewhere.example%2Fa.jpg&w=640&q=75",
            400,
        ),
        ("url=/_spark/image&w=640&q=75", 400),
        ("url=/..%2Fsecret.jpg&w=640&q=75", 400),
        ("url=/missing.jpg&w=640&q=75", 404),
        ("url=/icon.svg&w=640&q=75", 415),
    ] {
        assert_eq!(
            get(query.to_owned(), webp).await.status(),
            status,
            "{query}"
        );
    }
    server.shutdown().await.expect("the server must stop");
}

fn percent(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

fn directory_size(directory: &Path) -> u64 {
    std::fs::read_dir(directory)
        .expect("readable")
        .map(|entry| entry.expect("an entry").metadata().expect("metadata").len())
        .sum()
}

async fn start_with_cache(client_files: &Path, cache: &Path, limit: u64) -> spark::SparkServer {
    let config: AppConfig = serde_json::from_value(serde_json::json!({
        "images": { "deviceSizes": [100, 200, 300, 400], "imageSizes": [], "maxCacheBytes": limit }
    }))
    .expect("a valid config");
    Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixtures().join("app"), fixtures().join("app/index.js"))
        .client_assets(client_files)
        .image_cache(cache)
        .config(config)
        .isolates(1)
        .start()
        .await
        .expect("the server must start")
}

#[tokio::test]
async fn the_image_cache_stays_under_its_limit() {
    let root = tempfile::tempdir().expect("a temporary directory");
    let client_files = root.path().join("client");
    std::fs::create_dir_all(&client_files).expect("created");
    write_sources(&client_files);
    let cache = root.path().join("cache");
    std::fs::create_dir_all(&cache).expect("created");
    // What an interrupted write long ago left, and one perhaps still going on.
    let abandoned = cache.join("0123.99.tmp");
    std::fs::write(&abandoned, b"partial").expect("written");
    std::fs::File::options()
        .write(true)
        .open(&abandoned)
        .expect("opened")
        .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 60 * 60))
        .expect("dated");
    let recent = cache.join("4567.99.tmp");
    std::fs::write(&recent, b"partial").expect("written");

    let fetch = |base: String, width: u32| async move {
        let response = client()
            .get(format!("{base}/_spark/image?url=/photo.jpg&w={width}&q=75"))
            .header("accept", "image/webp")
            .send()
            .await
            .expect("works");
        assert_eq!(response.status(), 200);
        response.bytes().await.expect("a body").len() as u64
    };

    let server = start_with_cache(&client_files, &cache, 1_000_000).await;
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    assert!(!abandoned.exists(), "old partial writes are removed");
    assert!(recent.exists(), "recent ones may still be written");
    std::fs::remove_file(&recent).expect("removed");
    let mut sizes = Vec::new();
    for width in [100, 200, 300, 400] {
        sizes.push(fetch(base.clone(), width).await);
    }
    server.shutdown().await.expect("the server must stop");
    assert_eq!(
        std::fs::read_dir(&cache).expect("readable").count(),
        8,
        "every result is kept"
    );

    // Room for the two largest results only: starting with it trims the rest,
    // the least recently used first.
    let largest: u64 = sizes.iter().rev().take(2).sum();
    let limit = largest + 400;
    let server = start_with_cache(&client_files, &cache, limit).await;
    assert!(directory_size(&cache) <= limit);
    let base = format!("http://{}", server.addresses().first().expect("an address"));
    fetch(base.clone(), 100).await;
    assert!(
        directory_size(&cache) <= limit,
        "writing stays under the limit too"
    );
    server.shutdown().await.expect("the server must stop");
}
