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

//! Response compression, applied outside everything else so middleware sees
//! plain bodies.
//!
//! Streamed bodies are compressed chunk by chunk and flushed after each one:
//! a page that streams its Suspense boundaries keeps arriving in pieces
//! instead of waiting for the encoder's buffer to fill.

use std::io::Write;

use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use http_body_util::BodyExt;
use spark_transport::streaming::{self, StreamSender};

use crate::http::{Body, Response};

/// Bodies smaller than this gain too little to be worth the work.
const MINIMUM_SIZE: u64 = 1024;
/// Brotli quality for responses compressed as they are sent; the build
/// compresses static files at the highest quality instead.
const BROTLI_QUALITY: u32 = 4;
const BROTLI_WINDOW: u32 = 22;
const STREAM_DEPTH: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Encoding {
    Brotli,
    Gzip,
}

impl Encoding {
    pub(crate) fn token(self) -> &'static str {
        match self {
            Self::Brotli => "br",
            Self::Gzip => "gzip",
        }
    }

    /// The file name suffix of a precompressed variant.
    pub(crate) fn extension(self) -> &'static str {
        match self {
            Self::Brotli => "br",
            Self::Gzip => "gz",
        }
    }
}

/// The encodings the client accepts, best first.
pub(crate) fn accepted(headers: &HeaderMap) -> Vec<Encoding> {
    let mut brotli = None;
    let mut gzip = None;
    let mut any = None;
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(value) = value.to_str() else { continue };
        for entry in value.split(',') {
            let mut parts = entry.split(';');
            let name = parts.next().unwrap_or("").trim().to_ascii_lowercase();
            let quality = parts
                .filter_map(|parameter| parameter.trim().strip_prefix("q="))
                .find_map(|quality| quality.trim().parse::<f32>().ok())
                .unwrap_or(1.0);
            let accepted = quality > 0.0;
            match name.as_str() {
                "br" => brotli = Some(accepted),
                "gzip" | "x-gzip" => gzip = Some(accepted),
                "*" => any = Some(accepted),
                _ => {}
            }
        }
    }
    let mut encodings = Vec::new();
    if brotli.or(any) == Some(true) {
        encodings.push(Encoding::Brotli);
    }
    if gzip.or(any) == Some(true) {
        encodings.push(Encoding::Gzip);
    }
    encodings
}

/// Whether a content type gains from compression.
pub(crate) fn compressible(content_type: &str) -> bool {
    let essence = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    essence.starts_with("text/")
        || essence.ends_with("+json")
        || essence.ends_with("+xml")
        || matches!(
            essence.as_str(),
            "application/javascript"
                | "application/json"
                | "application/xml"
                | "application/wasm"
                | "image/svg+xml"
        )
}

/// Mark a response as varying with `Accept-Encoding`, once.
pub(crate) fn vary_on_encoding(headers: &mut HeaderMap) {
    let present = headers.get_all(header::VARY).iter().any(|value| {
        value.to_str().is_ok_and(|value| {
            value.split(',').any(|name| {
                matches!(name.trim(), "*") || name.trim().eq_ignore_ascii_case("accept-encoding")
            })
        })
    });
    if !present {
        headers.append(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
}

fn eligible(method: &Method, response: &Response) -> bool {
    let status = response.status();
    let headers = response.headers();
    let no_transform = headers.get_all(header::CACHE_CONTROL).iter().any(|value| {
        value
            .to_str()
            .is_ok_and(|value| value.contains("no-transform"))
    });
    *method != Method::HEAD
        && !status.is_informational()
        && status != StatusCode::NO_CONTENT
        && status != StatusCode::NOT_MODIFIED
        && status != StatusCode::PARTIAL_CONTENT
        && !headers.contains_key(header::CONTENT_ENCODING)
        && !headers.contains_key(header::CONTENT_RANGE)
        && !no_transform
        && headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(compressible)
}

/// Compress `response` with the best encoding the client accepts.
pub(crate) fn compress(method: &Method, accepted: &[Encoding], mut response: Response) -> Response {
    if !eligible(method, &response) {
        return response;
    }
    vary_on_encoding(response.headers_mut());
    let Some(encoding) = accepted.first().copied() else {
        return response;
    };
    if response
        .body()
        .content_length()
        .is_some_and(|length| length < MINIMUM_SIZE)
    {
        return response;
    }

    let (mut parts, body) = response.into_parts();
    let body = match body {
        Body::Bytes(bytes) => match Encoder::new(encoding).finish_with(&bytes) {
            Ok(compressed) => Body::Bytes(compressed),
            Err(error) => {
                tracing::error!(%error, "compressing a response failed; sending it as it is");
                return Response::from_parts(parts, Body::Bytes(bytes));
            }
        },
        Body::Empty => return Response::from_parts(parts, Body::Empty),
        streamed @ (Body::Stream(_) | Body::File(_)) => {
            let (sender, receiver) = streaming::channel(STREAM_DEPTH);
            tokio::spawn(compress_stream(streamed, Encoder::new(encoding), sender));
            Body::Stream(receiver)
        }
    };
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.remove(header::ACCEPT_RANGES);
    parts.headers.insert(
        header::CONTENT_ENCODING,
        HeaderValue::from_static(encoding.token()),
    );
    weaken_entity_tag(&mut parts.headers);
    Response::from_parts(parts, body)
}

/// A strong entity tag promises the exact bytes it was given for, which the
/// compressed body no longer is; as a weak tag it still revalidates.
fn weaken_entity_tag(headers: &mut HeaderMap) {
    let Some(tag) = headers.get(header::ETAG) else {
        return;
    };
    if tag.as_bytes().starts_with(b"W/") {
        return;
    }
    match HeaderValue::from_bytes(&[b"W/", tag.as_bytes()].concat()) {
        Ok(weak) => {
            headers.insert(header::ETAG, weak);
        }
        Err(error) => {
            tracing::error!(%error, "a strong entity tag could not be weakened; dropping it");
            headers.remove(header::ETAG);
        }
    }
}

async fn compress_stream(body: Body, mut encoder: Encoder, sender: StreamSender) {
    let mut frames = match body {
        Body::Stream(stream) => stream.boxed(),
        Body::File(file) => file
            .map_err(|error| streaming::StreamError::Aborted(error.to_string()))
            .boxed(),
        Body::Empty | Body::Bytes(_) => return,
    };
    while let Some(frame) = frames.frame().await {
        let data = match frame {
            Ok(frame) => match frame.into_data() {
                Ok(data) => data,
                // Trailers carry nothing to compress.
                Err(_) => continue,
            },
            Err(error) => {
                sender
                    .abort(format!("the uncompressed body failed: {error}"))
                    .await;
                return;
            }
        };
        match encoder.write_flushed(&data) {
            Ok(compressed) if compressed.is_empty() => {}
            Ok(compressed) => {
                if sender.send(compressed).await.is_err() {
                    return;
                }
            }
            Err(error) => {
                sender
                    .abort(format!("compressing the body failed: {error}"))
                    .await;
                return;
            }
        }
    }
    match encoder.finish() {
        Ok(rest) if rest.is_empty() => {}
        Ok(rest) => {
            if sender.send(rest).await.is_err() {
                tracing::debug!("the client left before the compressed body ended");
            }
        }
        Err(error) => {
            sender
                .abort(format!("finishing the compressed body failed: {error}"))
                .await
        }
    }
}

enum Encoder {
    Brotli(Box<brotli::CompressorWriter<Vec<u8>>>),
    Gzip(flate2::write::GzEncoder<Vec<u8>>),
}

impl Encoder {
    fn new(encoding: Encoding) -> Self {
        match encoding {
            Encoding::Brotli => Self::Brotli(Box::new(brotli::CompressorWriter::new(
                Vec::new(),
                4096,
                BROTLI_QUALITY,
                BROTLI_WINDOW,
            ))),
            Encoding::Gzip => Self::Gzip(flate2::write::GzEncoder::new(
                Vec::new(),
                flate2::Compression::default(),
            )),
        }
    }

    /// Compress `data` and flush, returning everything the encoder produced.
    fn write_flushed(&mut self, data: &[u8]) -> std::io::Result<Bytes> {
        let output = match self {
            Self::Brotli(writer) => {
                writer.write_all(data)?;
                writer.flush()?;
                writer.get_mut()
            }
            Self::Gzip(writer) => {
                writer.write_all(data)?;
                writer.flush()?;
                writer.get_mut()
            }
        };
        Ok(Bytes::from(std::mem::take(output)))
    }

    fn finish(self) -> std::io::Result<Bytes> {
        let output = match self {
            Self::Brotli(writer) => writer.into_inner(),
            Self::Gzip(writer) => writer.finish()?,
        };
        Ok(Bytes::from(output))
    }

    fn finish_with(mut self, data: &[u8]) -> std::io::Result<Bytes> {
        match &mut self {
            Self::Brotli(writer) => writer.write_all(data)?,
            Self::Gzip(writer) => writer.write_all(data)?,
        }
        self.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(accept: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Ok(value) = HeaderValue::from_str(accept) {
            headers.insert(header::ACCEPT_ENCODING, value);
        }
        headers
    }

    #[test]
    fn accept_encoding_is_read_with_qualities() {
        assert_eq!(
            accepted(&headers("gzip, deflate, br")),
            vec![Encoding::Brotli, Encoding::Gzip]
        );
        assert_eq!(
            accepted(&headers("gzip;q=1.0, br;q=0")),
            vec![Encoding::Gzip]
        );
        assert_eq!(
            accepted(&headers("*")),
            vec![Encoding::Brotli, Encoding::Gzip]
        );
        assert_eq!(accepted(&headers("*, br;q=0")), vec![Encoding::Gzip]);
        assert_eq!(accepted(&headers("identity")), vec![]);
        assert_eq!(accepted(&HeaderMap::new()), vec![]);
    }

    #[test]
    fn text_formats_are_compressible() {
        for content_type in [
            "text/html; charset=utf-8",
            "text/x-component",
            "application/javascript",
            "application/manifest+json",
            "image/svg+xml",
        ] {
            assert!(compressible(content_type), "{content_type}");
        }
        for content_type in ["image/png", "application/octet-stream", "font/woff2"] {
            assert!(!compressible(content_type), "{content_type}");
        }
    }

    fn tagged(tag: &'static str) -> Response {
        let mut response = crate::http::text(StatusCode::OK, "x".repeat(MINIMUM_SIZE as usize));
        response
            .headers_mut()
            .insert(header::ETAG, HeaderValue::from_static(tag));
        response
    }

    #[test]
    fn compressing_weakens_a_strong_entity_tag() {
        let compressed = compress(&Method::GET, &[Encoding::Gzip], tagged("\"abc\""));
        assert_eq!(
            compressed.headers().get(header::CONTENT_ENCODING),
            Some(&HeaderValue::from_static("gzip"))
        );
        assert_eq!(
            compressed.headers().get(header::ETAG),
            Some(&HeaderValue::from_static("W/\"abc\""))
        );

        let weak = compress(&Method::GET, &[Encoding::Gzip], tagged("W/\"abc\""));
        assert_eq!(
            weak.headers().get(header::ETAG),
            Some(&HeaderValue::from_static("W/\"abc\""))
        );

        let identity = compress(&Method::GET, &[], tagged("\"abc\""));
        assert_eq!(
            identity.headers().get(header::ETAG),
            Some(&HeaderValue::from_static("\"abc\""))
        );
    }
}
