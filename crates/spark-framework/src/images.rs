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

//! Images resized for the page that shows them: `/_spark/image?url=&w=&q=`,
//! what `<Image>` from `@jaldis/spark/image` points at.
//!
//! The work itself is an [`ImageBackend`]'s. The default, [`RustImages`], is
//! pure Rust apart from libwebp and needs nothing installed; with the
//! `libvips` feature, [`Libvips`] uses libvips instead. An application's own
//! server binary registers any backend with `SparkBuilder::images`.

use std::collections::HashMap;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use futures_util::FutureExt;
use futures_util::future::{BoxFuture, Shared};
use http::{HeaderValue, Method, StatusCode, header};
use percent_encoding::percent_decode_str;
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use crate::assets::StaticAssets;
use crate::config::{ImagesConfig, RemotePattern};
use crate::http::{self as spark_http, Body, Request, Response};

/// Where the endpoint answers.
pub const IMAGE_PATH: &str = "/_spark/image";

/// Sources larger than this are refused rather than decoded.
const MAXIMUM_SOURCE_BYTES: usize = 64 * 1024 * 1024;
/// Images with more pixels than this are refused, so a small file that
/// decodes to a huge bitmap cannot exhaust memory.
pub const MAXIMUM_PIXELS: u64 = 100_000_000;
const REMOTE_TIMEOUT: Duration = Duration::from_secs(7);
const HASHED_PREFIX: &str = "/.build/";
const YEAR: u64 = 365 * 24 * 60 * 60;

/// A format the endpoint reads or writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ImageFormat {
    Avif,
    Webp,
    Jpeg,
    Png,
    Gif,
}

impl ImageFormat {
    pub fn content_type(self) -> &'static str {
        match self {
            Self::Avif => "image/avif",
            Self::Webp => "image/webp",
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Gif => "image/gif",
        }
    }

    fn from_content_type(content_type: &str) -> Option<Self> {
        [Self::Avif, Self::Webp, Self::Jpeg, Self::Png, Self::Gif]
            .into_iter()
            .find(|format| format.content_type() == content_type)
    }
}

/// What one transform should produce.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImageRequest {
    /// The largest width wanted; images narrower than this keep their size.
    pub width: u32,
    /// 1 to 100.
    pub quality: u8,
    pub format: ImageFormat,
}

#[derive(Debug, thiserror::Error)]
pub enum ImageError {
    #[error("the image could not be read: {0}")]
    Unreadable(String),
    #[error("the image is too large: {0}")]
    TooLarge(String),
    #[error("the image could not be written as {format:?}: {message}")]
    Encode {
        format: ImageFormat,
        message: String,
    },
}

/// Turns a source image into the size and format a page asks for.
///
/// Implementations decode `source` (JPEG, PNG, WebP, AVIF or whatever they
/// read), apply its orientation, scale it down to at most `width` keeping
/// its aspect ratio (never up), and encode it as `format` without metadata.
/// They run on blocking threads, a few at a time.
pub trait ImageBackend: Send + Sync + 'static {
    /// Names the backend in cache keys, so switching backends does not serve
    /// results of the old one.
    fn name(&self) -> &str;

    /// Whether the backend writes `format`; the endpoint offers browsers only
    /// those it does.
    fn writes(&self, format: ImageFormat) -> bool;

    fn transform(&self, source: &[u8], request: &ImageRequest) -> Result<Vec<u8>, ImageError>;
}

/// The default backend: decoding by the `image` crate, resizing by
/// `fast_image_resize`, WebP by libwebp. It writes WebP, JPEG and PNG.
#[derive(Debug, Default, Clone, Copy)]
pub struct RustImages;

impl ImageBackend for RustImages {
    fn name(&self) -> &str {
        "rust"
    }

    fn writes(&self, format: ImageFormat) -> bool {
        matches!(
            format,
            ImageFormat::Webp | ImageFormat::Jpeg | ImageFormat::Png
        )
    }

    fn transform(&self, source: &[u8], request: &ImageRequest) -> Result<Vec<u8>, ImageError> {
        use image::{DynamicImage, ImageDecoder, ImageReader, Limits};

        let unreadable = |error: image::ImageError| ImageError::Unreadable(error.to_string());
        let mut reader = ImageReader::new(Cursor::new(source))
            .with_guessed_format()
            .map_err(|error| ImageError::Unreadable(error.to_string()))?;
        let mut limits = Limits::default();
        limits.max_alloc = Some(MAXIMUM_PIXELS * 8);
        reader.limits(limits);
        let mut decoder = reader.into_decoder().map_err(unreadable)?;
        let (width, height) = decoder.dimensions();
        if u64::from(width) * u64::from(height) > MAXIMUM_PIXELS {
            return Err(ImageError::TooLarge(format!("{width}×{height} pixels")));
        }
        let orientation = decoder.orientation().map_err(unreadable)?;
        let mut image = DynamicImage::from_decoder(decoder).map_err(unreadable)?;
        image.apply_orientation(orientation);
        let image = if image.color().has_alpha() {
            DynamicImage::ImageRgba8(image.to_rgba8())
        } else {
            DynamicImage::ImageRgb8(image.to_rgb8())
        };
        let image = scale_down(image, request.width)?;

        let encode_error = |message: String| ImageError::Encode {
            format: request.format,
            message,
        };
        let mut output = Vec::new();
        match request.format {
            ImageFormat::Webp => {
                let encoder = match &image {
                    DynamicImage::ImageRgba8(pixels) => {
                        webp::Encoder::from_rgba(pixels.as_raw(), pixels.width(), pixels.height())
                    }
                    _ => {
                        let pixels = image
                            .as_rgb8()
                            .ok_or_else(|| encode_error("unexpected pixel layout".to_owned()))?;
                        webp::Encoder::from_rgb(pixels.as_raw(), pixels.width(), pixels.height())
                    }
                };
                let encoded = encoder
                    .encode_simple(false, f32::from(request.quality))
                    .map_err(|error| encode_error(format!("{error:?}")))?;
                output.extend_from_slice(&encoded);
            }
            ImageFormat::Jpeg => {
                let pixels = image.to_rgb8();
                image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, request.quality)
                    .encode_image(&pixels)
                    .map_err(|error| encode_error(error.to_string()))?;
            }
            ImageFormat::Png => {
                image
                    .write_to(&mut Cursor::new(&mut output), image::ImageFormat::Png)
                    .map_err(|error| encode_error(error.to_string()))?;
            }
            ImageFormat::Avif | ImageFormat::Gif => {
                return Err(encode_error("this backend does not write it".to_owned()));
            }
        }
        Ok(output)
    }
}

fn scale_down(image: image::DynamicImage, width: u32) -> Result<image::DynamicImage, ImageError> {
    use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};

    if width == 0 || image.width() <= width {
        return Ok(image);
    }
    let scaled_height =
        (u64::from(image.height()) * u64::from(width)).div_ceil(u64::from(image.width()));
    let height = u32::try_from(scaled_height).unwrap_or(u32::MAX).max(1);
    let mut target = image::DynamicImage::new(width, height, image.color());
    Resizer::new()
        .resize(
            &image,
            &mut target,
            &ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3)),
        )
        .map_err(|error| ImageError::Unreadable(format!("resizing failed: {error}")))?;
    Ok(target)
}

#[cfg(feature = "libvips")]
pub use vips::Libvips;

#[cfg(feature = "libvips")]
mod vips {
    use std::sync::OnceLock;

    use libvips::ops::{
        self, ForeignHeifCompression, ForeignKeep, HeifsaveBufferOptions, JpegsaveBufferOptions,
        PngsaveBufferOptions, Size, ThumbnailBufferOptions, WebpsaveBufferOptions,
    };
    use libvips::{VipsApp, VipsImage};

    use super::{ImageBackend, ImageError, ImageFormat, ImageRequest, MAXIMUM_PIXELS};

    // libvips is started once per process and never shut down: starting it
    // again later is not supported.
    static RUNTIME: OnceLock<Result<VipsApp, String>> = OnceLock::new();

    /// A backend on libvips: shrink-on-load for JPEG and WebP, and AVIF
    /// output when libvips has HEIF support with an AV1 encoder.
    pub struct Libvips {
        avif: bool,
    }

    impl Libvips {
        /// Start libvips. `avif` offers AVIF output, which needs libheif with
        /// an AV1 encoder at run time.
        pub fn new(avif: bool) -> Result<Self, ImageError> {
            match RUNTIME
                .get_or_init(|| VipsApp::default("spark").map_err(|error| error.to_string()))
            {
                Ok(_) => Ok(Self { avif }),
                Err(message) => Err(ImageError::Unreadable(format!(
                    "libvips did not start: {message}"
                ))),
            }
        }
    }

    fn failed(error: libvips::error::Error) -> String {
        let detail = RUNTIME
            .get()
            .and_then(|runtime| runtime.as_ref().ok())
            .and_then(|app| app.error_buffer().ok())
            .unwrap_or_default()
            .trim()
            .to_owned();
        if detail.is_empty() {
            error.to_string()
        } else {
            format!("{error}: {detail}")
        }
    }

    impl ImageBackend for Libvips {
        fn name(&self) -> &str {
            "libvips"
        }

        fn writes(&self, format: ImageFormat) -> bool {
            match format {
                ImageFormat::Avif => self.avif,
                ImageFormat::Webp | ImageFormat::Jpeg | ImageFormat::Png => true,
                ImageFormat::Gif => false,
            }
        }

        fn transform(&self, source: &[u8], request: &ImageRequest) -> Result<Vec<u8>, ImageError> {
            let header = VipsImage::new_from_buffer(source, "")
                .map_err(|error| ImageError::Unreadable(failed(error)))?;
            let (width, height) = (header.get_width(), header.get_height());
            let pixels = u64::try_from(width).unwrap_or(0) * u64::try_from(height).unwrap_or(0);
            if pixels > MAXIMUM_PIXELS {
                return Err(ImageError::TooLarge(format!("{width}×{height} pixels")));
            }
            // `thumbnail` decodes at a reduced size where the format allows,
            // turns the image upright and converts it to sRGB. It reads
            // `source` lazily, while the result is encoded below, so it must
            // be the caller's buffer, not a temporary copy.
            let resized = ops::thumbnail_buffer_with_opts(
                source,
                i32::try_from(request.width).unwrap_or(i32::MAX),
                &ThumbnailBufferOptions {
                    height: 10_000_000,
                    size: Size::Down,
                    ..ThumbnailBufferOptions::default()
                },
            )
            .map_err(|error| ImageError::Unreadable(failed(error)))?;
            let quality = i32::from(request.quality);
            let encode_error = |error: libvips::error::Error| ImageError::Encode {
                format: request.format,
                message: failed(error),
            };
            let encoded = match request.format {
                ImageFormat::Webp => ops::webpsave_buffer_with_opts(
                    &resized,
                    &WebpsaveBufferOptions {
                        q: quality,
                        keep: ForeignKeep::None,
                        profile: None,
                        ..WebpsaveBufferOptions::default()
                    },
                ),
                ImageFormat::Avif => ops::heifsave_buffer_with_opts(
                    &resized,
                    &HeifsaveBufferOptions {
                        q: quality,
                        compression: ForeignHeifCompression::Av1,
                        keep: ForeignKeep::None,
                        profile: None,
                        ..HeifsaveBufferOptions::default()
                    },
                ),
                ImageFormat::Jpeg => ops::jpegsave_buffer_with_opts(
                    &resized,
                    &JpegsaveBufferOptions {
                        q: quality,
                        keep: ForeignKeep::None,
                        profile: None,
                        ..JpegsaveBufferOptions::default()
                    },
                ),
                ImageFormat::Png => ops::pngsave_buffer_with_opts(
                    &resized,
                    &PngsaveBufferOptions {
                        keep: ForeignKeep::None,
                        profile: None,
                        ..PngsaveBufferOptions::default()
                    },
                ),
                ImageFormat::Gif => {
                    return Err(ImageError::Encode {
                        format: request.format,
                        message: "this backend does not write it".to_owned(),
                    });
                }
            }
            .map_err(encode_error);
            drop(resized);
            encoded
        }
    }
}

/// What a source's first bytes say it is. SVG and anything unknown is
/// `None`: it is not resized.
fn sniff(bytes: &[u8]) -> Option<ImageFormat> {
    let at = |range: std::ops::Range<usize>| bytes.get(range);
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(ImageFormat::Jpeg)
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(ImageFormat::Png)
    } else if bytes.starts_with(b"GIF8") {
        Some(ImageFormat::Gif)
    } else if bytes.starts_with(b"RIFF") && at(8..12) == Some(b"WEBP") {
        Some(ImageFormat::Webp)
    } else if at(4..8) == Some(b"ftyp") && matches!(at(8..12), Some(b"avif" | b"avis")) {
        Some(ImageFormat::Avif)
    } else {
        None
    }
}

/// Whether a WebP file is animated: its extended header says so.
fn animated_webp(bytes: &[u8]) -> bool {
    bytes.get(12..16) == Some(b"VP8X") && bytes.get(20).is_some_and(|flags| flags & 0x02 != 0)
}

/// Where local images come from.
#[derive(Debug, Clone)]
pub(crate) enum LocalSource {
    /// The release's browser files.
    Files(StaticAssets),
    /// The dev server, which serves the application's files in development.
    Origin(String),
}

#[derive(Debug, Clone)]
struct Failure {
    status: StatusCode,
    message: String,
}

impl Failure {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

#[derive(Debug)]
struct Rendered {
    bytes: Bytes,
    content_type: &'static str,
    max_age: u64,
    immutable: bool,
    etag: String,
}

type Pending = Shared<BoxFuture<'static, Result<Arc<Rendered>, Failure>>>;

/// The image endpoint of one server.
pub(crate) struct ImageService {
    backend: Arc<dyn ImageBackend>,
    widths: Vec<u32>,
    qualities: Vec<u8>,
    formats: Vec<ImageFormat>,
    remote_patterns: Arc<Vec<RemotePattern>>,
    minimum_cache_ttl: u64,
    local: LocalSource,
    /// Taken off local URLs that carry it, as imported files' URLs do.
    base_path: String,
    cache: Option<Arc<DiskCache>>,
    client: reqwest::Client,
    running: Arc<Semaphore>,
    pending: Arc<Mutex<HashMap<String, Pending>>>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs())
}

fn digest(text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    hash.iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `*` matches one part (between `separator`s), `**` any number of them.
fn glob(pattern: &str, value: &str, separator: char) -> bool {
    fn matches(pattern: &[&str], value: &[&str]) -> bool {
        match (pattern.split_first(), value.split_first()) {
            (None, None) => true,
            (Some((&"**", rest)), _) => {
                matches(rest, value)
                    || value
                        .split_first()
                        .is_some_and(|(_, remaining)| matches(pattern, remaining))
            }
            (Some((part, rest)), Some((text, remaining))) => {
                (*part == "*" || part == text) && matches(rest, remaining)
            }
            _ => false,
        }
    }
    let pattern: Vec<&str> = pattern.split(separator).collect();
    let value: Vec<&str> = value.split(separator).collect();
    matches(&pattern, &value)
}

fn allowed(patterns: &[RemotePattern], url: &reqwest::Url) -> bool {
    patterns.iter().any(|pattern| {
        pattern
            .protocol
            .as_deref()
            .is_none_or(|protocol| protocol == url.scheme())
            && url
                .host_str()
                .is_some_and(|host| glob(&pattern.hostname, host, '.'))
            && pattern.port.as_deref().is_none_or(|port| {
                url.port()
                    .map(|value| value.to_string())
                    .unwrap_or_default()
                    == port
            })
            && pattern
                .pathname
                .as_deref()
                .is_none_or(|pathname| glob(pathname, url.path(), '/'))
            && pattern.search.as_deref().is_none_or(|search| {
                url.query()
                    .map(|query| format!("?{query}"))
                    .unwrap_or_default()
                    == search
            })
    })
}

fn max_age_of(headers: &http::HeaderMap) -> Option<u64> {
    let value = headers.get(header::CACHE_CONTROL)?.to_str().ok()?;
    value.split(',').find_map(|directive| {
        let directive = directive.trim();
        directive
            .strip_prefix("s-maxage=")
            .or_else(|| directive.strip_prefix("max-age="))
            .and_then(|seconds| seconds.parse().ok())
    })
}

/// A source image and how long it may be kept.
struct Source {
    bytes: Bytes,
    max_age: u64,
    immutable: bool,
}

impl ImageService {
    pub(crate) fn new(
        backend: Arc<dyn ImageBackend>,
        config: &ImagesConfig,
        local: LocalSource,
        base_path: &str,
        cache: Option<Arc<DiskCache>>,
    ) -> Result<Self, String> {
        let patterns = Arc::new(config.remote_patterns.clone());
        let redirects = Arc::clone(&patterns);
        let client = reqwest::Client::builder()
            .tls_backend_preconfigured(tls_config())
            .timeout(REMOTE_TIMEOUT)
            // Following a redirect to a host the patterns do not allow would
            // let any allowed host point the server anywhere.
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() >= 3 {
                    attempt.error("too many redirects")
                } else if allowed(&redirects, attempt.url()) {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            }))
            .build()
            .map_err(|error| format!("the image client could not be built: {error}"))?;
        let parallelism = std::thread::available_parallelism().map_or(2, std::num::NonZero::get);
        Ok(Self {
            backend,
            widths: config.widths(),
            qualities: config.qualities.clone(),
            formats: config
                .formats
                .iter()
                .filter_map(|format| ImageFormat::from_content_type(format))
                .collect(),
            remote_patterns: patterns,
            minimum_cache_ttl: config.minimum_cache_ttl,
            local,
            base_path: base_path.to_owned(),
            cache,
            client,
            running: Arc::new(Semaphore::new(parallelism)),
            pending: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// A local URL as the application's own path: imported files' URLs carry
    /// the base path, paths written in the application do not.
    fn within_application(&self, url: String) -> String {
        if self.base_path.is_empty() || !is_local(&url) {
            return url;
        }
        match url.strip_prefix(&self.base_path) {
            Some(rest) if rest.starts_with('/') => rest.to_owned(),
            _ => url,
        }
    }

    /// The answer for `/_spark/image`.
    pub(crate) async fn serve(&self, request: &Request) -> Response {
        let mut response = match self.answer(request).await {
            Ok(rendered) => respond(request, &rendered),
            Err(failure) => {
                crate::metrics::image_request("error");
                if failure.status.is_server_error() {
                    tracing::error!(status = %failure.status, message = failure.message, "an image could not be served");
                } else {
                    tracing::debug!(status = %failure.status, message = failure.message, "an image request was refused");
                }
                spark_http::text(failure.status, format!("{}\n", failure.message))
            }
        };
        spark_http::label(&mut response, "image");
        response
    }

    async fn answer(&self, request: &Request) -> Result<Arc<Rendered>, Failure> {
        if request.method() != Method::GET && request.method() != Method::HEAD {
            return Err(Failure::new(
                StatusCode::METHOD_NOT_ALLOWED,
                "only GET and HEAD",
            ));
        }
        let query = request.uri().query().unwrap_or("");
        let mut url = None;
        let mut width = None;
        let mut quality = None;
        for pair in query.split('&') {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            let value = percent_decode_str(&value.replace('+', " "))
                .decode_utf8_lossy()
                .into_owned();
            match name {
                "url" => url = Some(value),
                "w" => width = value.parse::<u32>().ok(),
                "q" => quality = value.parse::<u8>().ok(),
                _ => {}
            }
        }
        let url = url
            .filter(|url| !url.is_empty())
            .ok_or_else(|| Failure::new(StatusCode::BAD_REQUEST, "url is missing"))?;
        let url = self.within_application(url);
        let width = width
            .filter(|width| self.widths.contains(width))
            .ok_or_else(|| {
                Failure::new(
                    StatusCode::BAD_REQUEST,
                    "w is not one of the configured widths",
                )
            })?;
        let quality = quality
            .filter(|quality| self.qualities.contains(quality))
            .ok_or_else(|| {
                Failure::new(
                    StatusCode::BAD_REQUEST,
                    "q is not one of the configured qualities",
                )
            })?;
        let accept = request
            .headers()
            .get(header::ACCEPT)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let target =
            self.formats.iter().copied().find(|format| {
                accept.contains(format.content_type()) && self.backend.writes(*format)
            });

        let identity = self.identity(&url).await?;
        let key = digest(&format!(
            "{identity}\n{width}\n{quality}\n{target:?}\n{}",
            self.backend.name()
        ));
        if let Some(rendered) = self.cached(&key).await {
            crate::metrics::image_request("hit");
            return Ok(rendered);
        }

        let pending = {
            let mut pending = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(existing) = pending.get(&key) {
                existing.clone()
            } else {
                let work = self
                    .render(url, key.clone(), width, quality, target)
                    .boxed()
                    .shared();
                pending.insert(key.clone(), work.clone());
                work
            }
        };
        let result = pending.await;
        self.pending
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&key);
        result
    }

    /// What identifies a source's current content: a local file by its size
    /// and time, a remote one by its URL.
    async fn identity(&self, url: &str) -> Result<String, Failure> {
        if !is_local(url) {
            let parsed = reqwest::Url::parse(url).map_err(|_| {
                Failure::new(
                    StatusCode::BAD_REQUEST,
                    "url is neither a path nor an absolute URL",
                )
            })?;
            if !allowed(&self.remote_patterns, &parsed) {
                return Err(Failure::new(
                    StatusCode::BAD_REQUEST,
                    "url is not allowed by images.remotePatterns",
                ));
            }
            return Ok(url.to_owned());
        }
        if url.starts_with(IMAGE_PATH) {
            return Err(Failure::new(
                StatusCode::BAD_REQUEST,
                "url points at the image endpoint itself",
            ));
        }
        match &self.local {
            LocalSource::Files(assets) => {
                let path = self.local_path(assets, url)?;
                let metadata = tokio::fs::metadata(&path)
                    .await
                    .map_err(|_| Failure::new(StatusCode::NOT_FOUND, "there is no such image"))?;
                let modified = metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |duration| duration.as_nanos());
                Ok(format!("{url}\n{}\n{modified}", metadata.len()))
            }
            // Files change all the time in development, and nothing is kept.
            LocalSource::Origin(_) => Ok(format!("{url}\n{}", now())),
        }
    }

    fn local_path(&self, assets: &StaticAssets, url: &str) -> Result<PathBuf, Failure> {
        let path = url.split(['?', '#']).next().unwrap_or(url);
        let decoded = percent_decode_str(path).decode_utf8_lossy();
        assets
            .locate(&decoded)
            .ok_or_else(|| Failure::new(StatusCode::BAD_REQUEST, "url is not a file path"))
    }

    async fn cached(&self, key: &str) -> Option<Arc<Rendered>> {
        self.cache.as_ref()?.read(key).await.map(Arc::new)
    }

    fn render(
        &self,
        url: String,
        key: String,
        width: u32,
        quality: u8,
        target: Option<ImageFormat>,
    ) -> impl Future<Output = Result<Arc<Rendered>, Failure>> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        let running = Arc::clone(&self.running);
        let cache = self.cache.clone();
        let source = self.load(url);
        async move {
            let source = source.await?;
            let format = sniff(&source.bytes).ok_or_else(|| {
                Failure::new(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "the source is not a JPEG, PNG, GIF, WebP or AVIF image; SVG is served as it is",
                )
            })?;
            let passthrough = format == ImageFormat::Gif
                || (format == ImageFormat::Webp && animated_webp(&source.bytes));
            let (bytes, content_type) = if passthrough {
                // Animations would lose their frames; they are sent as they are.
                crate::metrics::image_request("passthrough");
                (source.bytes, format.content_type())
            } else {
                let output = target.unwrap_or(match format {
                    ImageFormat::Jpeg => ImageFormat::Jpeg,
                    _ => ImageFormat::Png,
                });
                let request = ImageRequest {
                    width,
                    quality,
                    format: output,
                };
                let _permit = running.acquire_owned().await.map_err(|_| {
                    Failure::new(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "the server is shutting down",
                    )
                })?;
                let started = Instant::now();
                let bytes =
                    tokio::task::spawn_blocking(move || backend.transform(&source.bytes, &request))
                        .await
                        .map_err(|error| {
                            Failure::new(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                format!("the image transform panicked: {error}"),
                            )
                        })?
                        .map_err(|error| match error {
                            ImageError::Unreadable(_) => {
                                Failure::new(StatusCode::UNSUPPORTED_MEDIA_TYPE, error.to_string())
                            }
                            ImageError::TooLarge(_) => {
                                Failure::new(StatusCode::PAYLOAD_TOO_LARGE, error.to_string())
                            }
                            ImageError::Encode { .. } => {
                                Failure::new(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                            }
                        })?;
                crate::metrics::image_transformed(started.elapsed());
                crate::metrics::image_request("miss");
                (Bytes::from(bytes), output.content_type())
            };
            let rendered = Rendered {
                bytes,
                content_type,
                max_age: source.max_age,
                immutable: source.immutable,
                etag: format!("\"{key}\""),
            };
            if let Some(cache) = cache
                && let Err(error) = cache.write(&key, &rendered).await
            {
                tracing::warn!(%error, directory = %cache.directory.display(), "a resized image could not be cached");
            }
            Ok(Arc::new(rendered))
        }
    }

    fn load(&self, url: String) -> impl Future<Output = Result<Source, Failure>> + Send + 'static {
        enum Location {
            File(PathBuf),
            Remote(String, u64),
        }
        let location = if !is_local(&url) {
            Ok(Location::Remote(url.clone(), self.minimum_cache_ttl))
        } else {
            match &self.local {
                LocalSource::Files(assets) => self.local_path(assets, &url).map(Location::File),
                // Development: nothing is kept, so the result expires at once.
                LocalSource::Origin(origin) => Ok(Location::Remote(format!("{origin}{url}"), 0)),
            }
        };
        let client = self.client.clone();
        let minimum = self.minimum_cache_ttl;
        async move {
            match location? {
                Location::File(path) => {
                    let bytes = tokio::fs::read(&path).await.map_err(|_| {
                        Failure::new(StatusCode::NOT_FOUND, "there is no such image")
                    })?;
                    if bytes.len() > MAXIMUM_SOURCE_BYTES {
                        return Err(Failure::new(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "the source image is too large",
                        ));
                    }
                    // Hashed build assets never change under their name.
                    let immutable = url.starts_with(HASHED_PREFIX);
                    Ok(Source {
                        bytes: Bytes::from(bytes),
                        max_age: if immutable { YEAR } else { minimum },
                        immutable,
                    })
                }
                Location::Remote(address, minimum) => fetch(&client, &address, minimum).await,
            }
        }
    }
}

fn is_local(url: &str) -> bool {
    url.starts_with('/') && !url.starts_with("//")
}

async fn fetch(client: &reqwest::Client, url: &str, minimum: u64) -> Result<Source, Failure> {
    let upstream = |message: String| Failure::new(StatusCode::BAD_GATEWAY, message);
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| upstream(format!("the source image could not be fetched: {error}")))?;
    if !response.status().is_success() {
        return Err(if response.status() == StatusCode::NOT_FOUND {
            Failure::new(StatusCode::NOT_FOUND, "there is no such image")
        } else {
            upstream(format!("the source image answered {}", response.status()))
        });
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAXIMUM_SOURCE_BYTES as u64)
    {
        return Err(Failure::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "the source image is too large",
        ));
    }
    let max_age = max_age_of(response.headers()).unwrap_or(0).max(minimum);
    let mut response = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| upstream(format!("the source image could not be read: {error}")))?
    {
        if bytes.len() + chunk.len() > MAXIMUM_SOURCE_BYTES {
            return Err(Failure::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "the source image is too large",
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Source {
        bytes: Bytes::from(bytes),
        max_age,
        immutable: false,
    })
}

/// Files a crashed or interrupted write left behind are removed once older
/// than this; younger ones may still be another server's write in progress.
const ABANDONED_AFTER: Duration = Duration::from_secs(60 * 60);

/// Resized images on disk, kept under a size limit by removing those used
/// least recently. Each result is two files: the image under its key, and
/// `<key>.json` with what it is and when it expires.
pub(crate) struct DiskCache {
    directory: PathBuf,
    limit: u64,
    index: Mutex<CacheIndex>,
}

#[derive(Default)]
struct CacheIndex {
    entries: HashMap<String, CacheEntry>,
    total: u64,
    /// Orders uses: starts after the newest file time found, so anything
    /// used while running counts as more recent than what was on disk.
    clock: u64,
}

struct CacheEntry {
    bytes: u64,
    used: u64,
}

impl CacheIndex {
    fn insert(&mut self, key: String, bytes: u64) {
        self.clock += 1;
        let used = self.clock;
        if let Some(previous) = self.entries.insert(key, CacheEntry { bytes, used }) {
            self.total -= previous.bytes;
        }
        self.total += bytes;
    }

    fn forget(&mut self, key: &str) {
        if let Some(entry) = self.entries.remove(key) {
            self.total -= entry.bytes;
        }
    }

    /// The least recently used keys to remove so the total drops to `target`.
    fn victims(&mut self, target: u64) -> Vec<String> {
        if self.total <= target {
            return Vec::new();
        }
        let mut order: Vec<(&String, &CacheEntry)> = self.entries.iter().collect();
        order.sort_by_key(|(_, entry)| entry.used);
        let mut remaining = self.total;
        let mut victims = Vec::new();
        for (key, entry) in order {
            if remaining <= target {
                break;
            }
            remaining -= entry.bytes;
            victims.push(key.clone());
        }
        for key in &victims {
            self.forget(key);
        }
        victims
    }
}

impl DiskCache {
    /// Open `directory`, learning what it holds, and trim it to `limit` bytes.
    pub(crate) async fn open(directory: PathBuf, limit: u64) -> std::io::Result<Self> {
        tokio::fs::create_dir_all(&directory).await?;
        let scanned = directory.clone();
        let index = tokio::task::spawn_blocking(move || scan(&scanned))
            .await
            .map_err(std::io::Error::other)??;
        let cache = Self {
            directory,
            limit,
            index: Mutex::new(index),
        };
        cache.trim().await;
        Ok(cache)
    }

    async fn read(&self, key: &str) -> Option<Rendered> {
        let meta = match tokio::fs::read_to_string(self.directory.join(format!("{key}.json"))).await
        {
            Ok(meta) => meta,
            Err(_) => {
                // Another server sharing the directory may have removed it.
                self.lock().forget(key);
                return None;
            }
        };
        let meta: serde_json::Value = serde_json::from_str(&meta).ok()?;
        let remaining = meta
            .get("expires")?
            .as_u64()?
            .checked_sub(now())
            .filter(|remaining| *remaining > 0)?;
        let content_type =
            ImageFormat::from_content_type(meta.get("contentType")?.as_str()?)?.content_type();
        let bytes = tokio::fs::read(self.directory.join(key)).await.ok()?;
        {
            let mut index = self.lock();
            index.clock += 1;
            let clock = index.clock;
            if let Some(entry) = index.entries.get_mut(key) {
                entry.used = clock;
            }
        }
        Some(Rendered {
            bytes: Bytes::from(bytes),
            content_type,
            max_age: remaining,
            immutable: meta.get("immutable")?.as_bool()?,
            etag: format!("\"{key}\""),
        })
    }

    async fn write(&self, key: &str, rendered: &Rendered) -> std::io::Result<()> {
        let meta = serde_json::json!({
            "expires": now() + rendered.max_age,
            "contentType": rendered.content_type,
            "immutable": rendered.immutable,
        })
        .to_string();
        let size = (rendered.bytes.len() + meta.len()) as u64;
        // A result larger than the whole cache would only push everything out.
        if size > self.limit {
            return Ok(());
        }
        let temporary = self
            .directory
            .join(format!("{key}.{}.tmp", std::process::id()));
        tokio::fs::write(&temporary, &rendered.bytes).await?;
        tokio::fs::rename(&temporary, self.directory.join(key)).await?;
        // The metadata goes last: a result is only found once it is complete.
        tokio::fs::write(&temporary, &meta).await?;
        tokio::fs::rename(&temporary, self.directory.join(format!("{key}.json"))).await?;
        self.lock().insert(key.to_owned(), size);
        self.trim().await;
        Ok(())
    }

    /// Once over the limit, remove the least recently used results until a
    /// tenth of the room is free again, so trimming is not needed at every write.
    async fn trim(&self) {
        let victims = {
            let mut index = self.lock();
            if index.total <= self.limit {
                Vec::new()
            } else {
                index.victims(self.limit - self.limit / 10)
            }
        };
        for key in victims {
            // The metadata first, so a half-removed result is never found.
            for name in [format!("{key}.json"), key.clone()] {
                match tokio::fs::remove_file(self.directory.join(&name)).await {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        tracing::warn!(%error, file = name, "a cached image could not be removed");
                    }
                }
            }
        }
        crate::metrics::image_cache_bytes(self.lock().total);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, CacheIndex> {
        self.index.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// What a cache directory holds, removing what interrupted writes left.
fn scan(directory: &std::path::Path) -> std::io::Result<CacheIndex> {
    let mut files: HashMap<String, (u64, u64)> = HashMap::new();
    let mut index = CacheIndex::default();
    let abandoned = SystemTime::now()
        .checked_sub(ABANDONED_AFTER)
        .unwrap_or(UNIX_EPOCH);
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        let metadata = entry.metadata()?;
        if !metadata.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
        if name.ends_with(".tmp") {
            if modified < abandoned {
                remove_quietly(&entry.path());
            }
            continue;
        }
        let seconds = modified
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_secs());
        files.insert(name, (metadata.len(), seconds));
    }
    for (name, (bytes, used)) in &files {
        let Some(key) = name.strip_suffix(".json") else {
            continue;
        };
        if let Some((image_bytes, _)) = files.get(key) {
            index.entries.insert(
                key.to_owned(),
                CacheEntry {
                    bytes: bytes + image_bytes,
                    used: *used,
                },
            );
            index.total += bytes + image_bytes;
            index.clock = index.clock.max(*used);
        }
    }
    // An image without metadata is a write that never finished.
    for (name, (_, used)) in &files {
        let complete = name.ends_with(".json") || files.contains_key(&format!("{name}.json"));
        if !complete && UNIX_EPOCH + Duration::from_secs(*used) < abandoned {
            remove_quietly(&directory.join(name));
        }
    }
    Ok(index)
}

fn remove_quietly(path: &std::path::Path) {
    if let Err(error) = std::fs::remove_file(path)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(%error, file = %path.display(), "a leftover cache file could not be removed");
    }
}

fn respond(request: &Request, rendered: &Rendered) -> Response {
    let not_modified = request
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|tags| tags.split(',').any(|tag| tag.trim() == rendered.etag));
    let mut response = if not_modified {
        let mut response = http::Response::new(Body::Empty);
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        response
    } else if request.method() == Method::HEAD {
        let mut response = http::Response::new(Body::Empty);
        response.headers_mut().insert(
            header::CONTENT_LENGTH,
            HeaderValue::from(rendered.bytes.len()),
        );
        response
    } else {
        http::Response::new(Body::Bytes(rendered.bytes.clone()))
    };
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(rendered.content_type),
    );
    let cache_control = if rendered.immutable {
        format!("public, max-age={}, immutable", rendered.max_age)
    } else {
        format!("public, max-age={}, must-revalidate", rendered.max_age)
    };
    if let Ok(value) = HeaderValue::from_str(&cache_control) {
        headers.insert(header::CACHE_CONTROL, value);
    }
    if let Ok(value) = HeaderValue::from_str(&rendered.etag) {
        headers.insert(header::ETAG, value);
    }
    headers.insert(header::VARY, HeaderValue::from_static("accept"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    // A source could be an image that is also a document; it must never run.
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'; sandbox"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    response
}

/// TLS for fetching remote images, on the same provider as the server.
pub(crate) fn tls_config() -> rustls::ClientConfig {
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_or_else(
        |_| {
            rustls::ClientConfig::builder()
                .with_root_certificates(roots.clone())
                .with_no_client_auth()
        },
        |builder| {
            builder
                .with_root_certificates(roots.clone())
                .with_no_client_auth()
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_index_gives_up_the_least_recently_used() {
        let mut index = CacheIndex::default();
        index.insert("a".to_owned(), 40);
        index.insert("b".to_owned(), 40);
        index.insert("c".to_owned(), 40);
        index.clock += 1;
        let clock = index.clock;
        if let Some(entry) = index.entries.get_mut("a") {
            entry.used = clock;
        }
        assert_eq!(index.victims(90), ["b"]);
        assert_eq!(index.total, 80);
        index.insert("a".to_owned(), 10);
        assert_eq!(index.total, 50, "a replaced result counts once");
        assert!(index.victims(100).is_empty());
    }

    #[test]
    fn globs_match_labels_and_segments() {
        assert!(glob("*.example.com", "cdn.example.com", '.'));
        assert!(!glob("*.example.com", "a.cdn.example.com", '.'));
        assert!(glob("**.example.com", "a.cdn.example.com", '.'));
        assert!(glob("/images/**", "/images/a/b.jpg", '/'));
        assert!(!glob("/images/*", "/images/a/b.jpg", '/'));
        assert!(glob("/images/*", "/images/b.jpg", '/'));
    }

    #[test]
    fn remote_patterns_check_every_part() {
        let patterns = [RemotePattern {
            protocol: Some("https".to_owned()),
            hostname: "**.example.com".to_owned(),
            port: None,
            pathname: Some("/media/**".to_owned()),
            search: None,
        }];
        let url = |text: &str| reqwest::Url::parse(text).expect("a URL");
        assert!(allowed(
            &patterns,
            &url("https://cdn.example.com/media/a.jpg")
        ));
        assert!(!allowed(
            &patterns,
            &url("http://cdn.example.com/media/a.jpg")
        ));
        assert!(!allowed(&patterns, &url("https://example.org/media/a.jpg")));
        assert!(!allowed(
            &patterns,
            &url("https://cdn.example.com/other/a.jpg")
        ));
    }

    #[test]
    fn sniffing_recognises_formats_and_animation() {
        assert_eq!(sniff(b"\xff\xd8\xff\xe0rest"), Some(ImageFormat::Jpeg));
        assert_eq!(sniff(b"GIF89a"), Some(ImageFormat::Gif));
        assert_eq!(sniff(b"<svg xmlns=\"\"></svg>"), None);
        let mut animated = b"RIFF\0\0\0\0WEBPVP8X\0\0\0\0\x02".to_vec();
        animated.resize(30, 0);
        assert_eq!(sniff(&animated), Some(ImageFormat::Webp));
        assert!(animated_webp(&animated));
    }
}
