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

//! The browser bundle and public files, served before any request reaches the
//! application.

use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use http::{HeaderValue, Method, StatusCode};
use spark_transport::files::{self, OpenFile, ResolvedRange};

use crate::compression::{self, Encoding};
use crate::http::{self as spark_http, Body, Request, Response};

/// Files whose names carry a content hash never change under the same URL.
const HASHED_PREFIX: &str = "/.build/";
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
pub(crate) const REVALIDATE: &str = "public, max-age=0, must-revalidate";

#[derive(Debug, Clone)]
pub(crate) struct StaticAssets {
    root: PathBuf,
}

impl StaticAssets {
    pub(crate) fn new(root: &Path) -> std::io::Result<Self> {
        Ok(Self {
            root: root.canonicalize()?,
        })
    }

    /// The response for a file under the root, or `None` when the request is
    /// not for one and should go on to the application.
    ///
    /// A precompressed variant written by the build (`name.br`, `name.gz`) is
    /// sent instead when the client accepts its encoding.
    pub(crate) async fn serve(&self, request: &Request) -> Option<Response> {
        let method = request.method();
        if method != Method::GET && method != Method::HEAD {
            return None;
        }
        let url_path = request.uri().path();
        let path = self.locate(url_path)?;
        let cache_control = if url_path.starts_with(HASHED_PREFIX) {
            IMMUTABLE
        } else {
            REVALIDATE
        };
        self.serve_file(request, &path, cache_control, None).await
    }

    /// The response for `path`, a file under the root, sent as
    /// `content_type` if given and otherwise as its name says.
    pub(crate) async fn serve_file(
        &self,
        request: &Request,
        path: &Path,
        cache_control: &'static str,
        content_type: Option<&'static str>,
    ) -> Option<Response> {
        let method = request.method();
        let content_type = content_type.map_or_else(|| files::content_type(path), str::to_owned);
        let compressible = compression::compressible(&content_type);

        // The precompressed variant is looked for before the file itself, as
        // opening a small file reads it whole, and that read would be thrown
        // away whenever a variant is sent instead.
        let variant = if compressible {
            self.variant(path, request).await
        } else {
            None
        };
        let (file, encoding) = match variant {
            Some((file, encoding)) => (file, Some(encoding)),
            None => match OpenFile::open(path).await {
                Ok(file) => (file, None),
                Err(error) if error.is_not_found() => return None,
                Err(error) => {
                    tracing::debug!(%error, "a static file could not be opened");
                    return None;
                }
            },
        };
        let last_modified = file.last_modified();

        let mut response = if not_modified_since(request, file.modified) {
            let mut response = http::Response::new(Body::Empty);
            *response.status_mut() = StatusCode::NOT_MODIFIED;
            response
        } else {
            let size = file.size;
            let body = if method == Method::HEAD {
                Body::Empty
            } else {
                match file.into_body(ResolvedRange::Full { size }).await {
                    Ok(body) => Body::File(body),
                    Err(error) => {
                        tracing::error!(%error, "reading a static file failed");
                        return Some(spark_http::text(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "Internal Server Error\n",
                        ));
                    }
                }
            };
            let mut response = http::Response::new(body);
            let headers = response.headers_mut();
            if method == Method::HEAD {
                // The empty body would otherwise announce a length of zero.
                headers.insert(http::header::CONTENT_LENGTH, HeaderValue::from(size));
            }
            if let Some(encoding) = encoding {
                headers.insert(
                    http::header::CONTENT_ENCODING,
                    HeaderValue::from_static(encoding.token()),
                );
            }
            response
        };

        let headers = response.headers_mut();
        if let Ok(value) = HeaderValue::from_str(&content_type) {
            headers.insert(http::header::CONTENT_TYPE, value);
        }
        headers.insert(
            http::header::CACHE_CONTROL,
            HeaderValue::from_static(cache_control),
        );
        if compressible {
            compression::vary_on_encoding(headers);
        }
        if let Some(last_modified) =
            last_modified.and_then(|value| HeaderValue::from_str(&value).ok())
        {
            headers.insert(http::header::LAST_MODIFIED, last_modified);
        }
        spark_http::label(&mut response, "static");
        Some(response)
    }

    /// The best precompressed variant of `path` the client accepts.
    async fn variant(&self, path: &Path, request: &Request) -> Option<(OpenFile, Encoding)> {
        for encoding in compression::accepted(request.headers()) {
            let mut name = path.as_os_str().to_owned();
            name.push(".");
            name.push(encoding.extension());
            match OpenFile::open(PathBuf::from(name)).await {
                Ok(file) => return Some((file, encoding)),
                Err(error) if error.is_not_found() => {}
                Err(error) => {
                    tracing::warn!(%error, "a precompressed static file could not be opened");
                }
            }
        }
        None
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    /// Map a URL path onto the root. Anything that could climb out of it is
    /// refused outright rather than normalised.
    pub(crate) fn locate(&self, url_path: &str) -> Option<PathBuf> {
        let relative = Path::new(url_path.trim_start_matches('/'));
        if relative.as_os_str().is_empty() {
            return None;
        }
        let only_plain_names = relative
            .components()
            .all(|component| matches!(component, Component::Normal(_)));
        if !only_plain_names || url_path.contains('\0') || url_path.contains('\\') {
            return None;
        }
        Some(self.root.join(relative))
    }
}

/// Whether the client's copy, dated by `If-Modified-Since`, is still current.
fn not_modified_since(request: &Request, modified: Option<SystemTime>) -> bool {
    let (Some(modified), Some(since)) = (
        modified,
        request
            .headers()
            .get(http::header::IF_MODIFIED_SINCE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| httpdate::parse_http_date(value).ok()),
    ) else {
        return false;
    };
    // HTTP dates have whole seconds; the file's time is finer.
    let seconds = |time: SystemTime| {
        time.duration_since(SystemTime::UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .ok()
    };
    match (seconds(modified), seconds(since)) {
        (Some(modified), Some(since)) => modified <= since,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_that_could_escape_the_root_are_refused() {
        let assets = StaticAssets::new(Path::new(env!("CARGO_MANIFEST_DIR"))).expect("exists");
        for path in [
            "/",
            "/../Cargo.toml",
            "/assets/../../x",
            "/./Cargo.toml",
            "/a\\b",
            "/a\0b",
        ] {
            assert_eq!(assets.locate(path), None, "{path:?}");
        }
        assert_eq!(
            assets.locate("/.build/index-abc.js"),
            Some(assets.root.join(".build/index-abc.js"))
        );
    }

    fn get(path: &str, accept_encoding: Option<&'static str>) -> Request {
        let mut request = http::Request::new(spark_http::RequestBody::Empty);
        *request.uri_mut() = path.parse().expect("a path");
        if let Some(value) = accept_encoding {
            request.headers_mut().insert(
                http::header::ACCEPT_ENCODING,
                HeaderValue::from_static(value),
            );
        }
        request
    }

    #[tokio::test]
    async fn a_precompressed_variant_is_sent_when_accepted() {
        let directory = tempfile::tempdir().expect("a directory");
        std::fs::write(directory.path().join("app.js"), "plain").expect("written");
        std::fs::write(directory.path().join("app.js.br"), "brotli").expect("written");
        let assets = StaticAssets::new(directory.path()).expect("exists");

        let response = assets
            .serve(&get("/app.js", Some("br, gzip")))
            .await
            .expect("served");
        let headers = response.headers();
        assert_eq!(
            headers.get(http::header::CONTENT_ENCODING),
            Some(&HeaderValue::from_static("br"))
        );
        assert_eq!(
            headers.get(http::header::CONTENT_TYPE),
            Some(&HeaderValue::from_static("text/javascript"))
        );
        let body = response.into_body().collect().await.expect("read");
        assert_eq!(body, "brotli");

        let response = assets
            .serve(&get("/app.js", Some("gzip")))
            .await
            .expect("served");
        assert!(
            !response
                .headers()
                .contains_key(http::header::CONTENT_ENCODING)
        );
        let body = response.into_body().collect().await.expect("read");
        assert_eq!(body, "plain");
    }
}
